# Bun bmalloc Crash Analysis (JSON.stringify OOM on Windows)

## Crash Summary

Bun v1.3.11 crashes on Windows x86_64 (StandaloneExecutable) with an **illegal instruction** during `JSON.stringify`. The root cause is a memory allocation failure in bmalloc's `commit_impl` when the JSON serialization buffer grows too large.

## Crash Call Chain

```
JSON.stringify (JavaScript)
  -> JSC::Stringifier::stringify
    -> JSC::Stringifier::appendStringifiedValue
      -> JSC::Stringifier::Holder::appendNextProperty  (iterating object properties)
        -> JSC::Stringifier::appendStringifiedValue
          -> WTF::StringBuilder::appendQuotedJSONString  (escaping string value)
            -> WTF::StringBuilder::extendBufferForAppendingWithUpconvert  (char -> char16_t)
              -> WTF::StringBuilder::reallocateBuffer
                -> WTF::StringImpl::tryReallocate
                  -> bmalloc::api::tryRealloc
                    -> pas_try_reallocate -> pas_large_heap_try_allocate_user_allocation
                      -> commit_all -> commit -> pas_page_malloc_commit
                        -> commit_impl  (pas_page_malloc.c:365)
                          -> PAS_ASSERT(virtual_alloc_with_retry(...))  <-- CRASH
```

## Root Cause

On Windows, `commit_impl` (pas_page_malloc.c:365) calls `VirtualAlloc(MEM_COMMIT)` to commit virtual memory pages. When the system's commit charge (physical RAM + pagefile) is exhausted, `VirtualAlloc` returns `NULL`. After 10 retries with 50ms delays, `virtual_alloc_with_retry` still returns `NULL`, and the `PAS_ASSERT` fires, causing an illegal instruction (UD2).

The `extendBufferForAppendingWithUpconvert` path doubles memory usage because it upconverts the internal buffer from 8-bit (Latin-1) to 16-bit (UTF-16) encoding when non-ASCII characters are encountered in the JSON output.

## Triggering Code Paths in opencode

During `serve`, several code paths call `JSON.stringify` on potentially large objects:

### 1. Token Estimation during Compaction (MOST LIKELY)

**File**: `packages/opencode/src/session/compaction.ts:241`
```typescript
const msgs = yield* MessageV2.toModelMessagesEffect(input.messages, input.model)
return Token.estimate(JSON.stringify(msgs))
```

This converts **ALL** session messages (including full tool outputs) into model messages and JSON-serializes the entire array. For a long session with many tool calls (each producing up to 50KB output), this single `JSON.stringify` call can produce a string of hundreds of megabytes.

### 2. SSE Event Streaming

**File**: `packages/opencode/src/server/routes/instance/event.ts:70`
```typescript
const unsub = Bus.subscribeAll((event) => {
  q.push(JSON.stringify(event))
})
```

**File**: `packages/opencode/src/server/routes/global.ts:132`
```typescript
q.push(JSON.stringify(event))
```

Every bus event is JSON-serialized. The `message.part.updated` event carries the full `ToolPart` including its `ToolStateCompleted.output` string. Individual events are typically <=50KB, but rapid accumulation of events with large tool outputs (e.g., bash command output, file reads) could stress memory.

### 3. Session Prompt Response

**File**: `packages/opencode/src/server/routes/instance/session.ts:895`
```typescript
void stream.write(JSON.stringify(msg))
```

The full prompt response (assistant message + all parts) is serialized. For a single prompt that triggers many tool calls, the response can be very large.

### 4. Storage Writes

**File**: `packages/opencode/src/storage/storage.ts:167`
```typescript
yield* fs.writeWithDirs(next, JSON.stringify(message, null, 2))
```

Messages are written to disk with pretty-printing (`null, 2`), which adds whitespace and increases the output size by ~30-50%.

## Why Compaction is the Most Likely Trigger

1. **Scale**: It serializes ALL messages at once, not just one event or one message
2. **Frequency**: Compaction runs automatically when context overflows
3. **Data size**: Each tool output can be up to 50KB. A session with 200 tool calls = ~10MB of raw tool output, which after JSON serialization + Unicode escaping + UTF-16 upconversion = ~30-60MB+
4. **No streaming**: Unlike event/SSE paths that serialize one event at a time, compaction serializes everything in one `JSON.stringify` call
5. **Windows memory**: StandaloneExecutable on Windows may have more constrained commit charge

## Reproduction Strategy

The reproduction script (see `repro-crash.ts`) simulates the compaction path by:
1. Creating session data structures matching opencode's format
2. Filling tool parts with large outputs containing non-ASCII characters (triggers UTF-16 upconversion)
3. Progressively increasing data size until `JSON.stringify` triggers OOM
4. Calling `JSON.stringify` in patterns matching each code path above
