/**
 * Bun bmalloc crash reproduction script
 *
 * This script reproduces the crash that occurs when JSON.stringify is called
 * on very large objects during opencode's serve operation, causing bmalloc's
 * commit_impl to fail on Windows when VirtualAlloc(MEM_COMMIT) cannot commit
 * enough pages.
 *
 * The crash manifests as an "Illegal instruction" at pas_page_malloc.c:365
 * because PAS_ASSERT(virtual_alloc_with_retry(...)) fires when the system
 * runs out of commit charge.
 *
 * Run: bun run specs/crash-analysis/repro-crash.ts [scenario] [sizeMultiplier]
 *
 * Scenarios:
 *   compaction  - Simulates Token.estimate(JSON.stringify(msgs)) in compaction.ts
 *   event       - Simulates q.push(JSON.stringify(event)) in event.ts
 *   prompt      - Simulates stream.write(JSON.stringify(msg)) in session.ts
 *   storage     - Simulates fs.writeWithDirs(path, JSON.stringify(msg, null, 2)) in storage.ts
 *   all         - Runs all scenarios sequentially (default)
 *
 * sizeMultiplier: controls data size (default=1, increase for larger data)
 *   - On machines with lots of RAM, use higher values (e.g., 10, 50)
 *   - On Windows with limited commit charge, even sizeMultiplier=1 may crash
 */

// --- Data structure factories matching opencode's schema ---

function makePartID(index: number) {
  return `part_${String(index).padStart(8, "0")}`
}

function makeMessageID(index: number) {
  return `msg_${String(index).padStart(8, "0")}`
}

function makeSessionID() {
  return `session_${Date.now()}_${Math.random().toString(36).slice(2)}`
}

/**
 * Generate a large tool output string with non-ASCII characters.
 *
 * Non-ASCII content is critical because it triggers the UTF-16 upconversion
 * path in WTF::StringBuilder (extendBufferForAppendingWithUpconvert),
 * which doubles memory usage compared to 8-bit (Latin-1) mode.
 *
 * The crash stack shows: StringBuilder::extendBufferForAppendingWithUpconvert
 * -> reallocateBuffer -> StringImpl::tryReallocate -> bmalloc OOM
 */
function generateToolOutput(sizeBytes: number): string {
  const lines: string[] = []
  let currentSize = 0
  let lineNum = 0

  while (currentSize < sizeBytes) {
    lineNum++
    // Mix ASCII and non-ASCII to trigger upconversion. Use Unicode characters
    // that are common in real tool outputs (CJK, emoji, special chars)
    const line =
      lineNum % 5 === 0
        ? `  ${lineNum} | \u4ee3\u7801\u8f93\u51fa\u7ed3\u679c: \u6d4b\u8bd5\u884c ${lineNum} - \u5305\u542b\u4e2d\u6587\u5b57\u7b26\u548c\u7279\u6b8a\u5b57\u7b26 \u2605\u2606\u2764\ufe0f \u26a0\ufe0f\n`
        : `  ${lineNum} | export const handler${lineNum} = async (req: Request) => { return new Response("ok ${lineNum}"); };\n`
    lines.push(line)
    currentSize += line.length
  }

  return lines.join("")
}

/**
 * Create a ToolPart matching opencode's MessageV2.ToolPart schema
 * with a ToolStateCompleted state containing a large output string.
 */
function makeToolPart(msgIndex: number, partIndex: number, outputSizeBytes: number) {
  return {
    id: makePartID(partIndex),
    sessionID: "session_placeholder",
    messageID: makeMessageID(msgIndex),
    type: "tool" as const,
    callID: `call_${msgIndex}_${partIndex}`,
    tool: partIndex % 3 === 0 ? "bash" : partIndex % 3 === 1 ? "read" : "webfetch",
    state: {
      status: "completed" as const,
      input: {
        command: `cat /large/file_${partIndex}.ts`,
        description: `Reading file ${partIndex}`,
      },
      output: generateToolOutput(outputSizeBytes),
      title: `Tool call #${partIndex}`,
      metadata: {
        output: `...preview of output ${partIndex}...`,
        truncated: outputSizeBytes > 50 * 1024,
        description: `Executed tool ${partIndex}`,
      },
      time: {
        start: Date.now() - 5000,
        end: Date.now(),
      },
    },
  }
}

/**
 * Create a TextPart matching opencode's MessageV2.TextPart schema
 */
function makeTextPart(msgIndex: number, partIndex: number) {
  return {
    id: makePartID(partIndex),
    sessionID: "session_placeholder",
    messageID: makeMessageID(msgIndex),
    type: "text" as const,
    text: `I'll help you with task ${msgIndex}. Let me analyze the code and make the necessary changes.\n\nFirst, I'll read the relevant files to understand the current implementation.\n\n\u8fd9\u662f\u4e00\u4e2a\u590d\u6742\u7684\u4efb\u52a1\uff0c\u9700\u8981\u4ed4\u7ec6\u5206\u6790\u3002`,
    time: {
      start: Date.now() - 10000,
      end: Date.now(),
    },
  }
}

/**
 * Create an assistant message with multiple parts, matching the structure
 * used in opencode's session processing.
 */
function makeAssistantMessage(
  sessionID: string,
  msgIndex: number,
  toolCount: number,
  toolOutputSize: number,
) {
  const parts: ReturnType<typeof makeToolPart | typeof makeTextPart>[] = []
  let partIndex = 0

  // Start with a text part (assistant's reasoning)
  parts.push(makeTextPart(msgIndex, partIndex++))

  // Add tool call parts with large outputs
  for (let i = 0; i < toolCount; i++) {
    parts.push(makeToolPart(msgIndex, partIndex++, toolOutputSize))
  }

  return {
    info: {
      id: makeMessageID(msgIndex),
      sessionID,
      role: "assistant" as const,
      parentID: makeMessageID(msgIndex - 1),
      providerID: "anthropic",
      modelID: "claude-sonnet-4-20250514",
      tokens: {
        input: 50000,
        output: 4000,
        reasoning: 1000,
        cache: { read: 45000, write: 5000 },
      },
      time: { created: Date.now() },
    },
    parts: parts.map((p) => ({ ...p, sessionID })),
  }
}

/**
 * Create a user message
 */
function makeUserMessage(sessionID: string, msgIndex: number) {
  return {
    info: {
      id: makeMessageID(msgIndex),
      sessionID,
      role: "user" as const,
      time: { created: Date.now() },
    },
    parts: [
      {
        id: makePartID(0),
        sessionID,
        messageID: makeMessageID(msgIndex),
        type: "text" as const,
        text: `Please help me fix the bug in file${msgIndex}.ts. The function returns undefined when it should return an array. \u8bf7\u5e2e\u6211\u4fee\u590d\u8fd9\u4e2a bug\u3002`,
      },
    ],
  }
}

/**
 * Build a full session conversation with alternating user/assistant messages
 */
function buildSession(opts: {
  turnCount: number
  toolCallsPerTurn: number
  toolOutputSizeBytes: number
}) {
  const sessionID = makeSessionID()
  const messages: ReturnType<typeof makeUserMessage | typeof makeAssistantMessage>[] = []

  for (let turn = 0; turn < opts.turnCount; turn++) {
    const userIdx = turn * 2
    const assistantIdx = turn * 2 + 1
    messages.push(makeUserMessage(sessionID, userIdx))
    messages.push(makeAssistantMessage(sessionID, assistantIdx, opts.toolCallsPerTurn, opts.toolOutputSizeBytes))
  }

  return { sessionID, messages }
}

// --- Scenario runners ---

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function logMemory(label: string) {
  if (typeof process !== "undefined" && process.memoryUsage) {
    const mem = process.memoryUsage()
    console.log(`  [memory@${label}] rss=${formatBytes(mem.rss)} heap=${formatBytes(mem.heapUsed)}/${formatBytes(mem.heapTotal)}`)
  }
}

/**
 * Scenario 1: Compaction path (MOST LIKELY trigger)
 *
 * Reproduces: packages/opencode/src/session/compaction.ts:241
 *   Token.estimate(JSON.stringify(msgs))
 *
 * This converts ALL session messages to model messages and then
 * JSON-serializes the entire array in one call.
 */
function scenarioCompaction(sizeMultiplier: number) {
  console.log("\n=== Scenario: Compaction (Token.estimate) ===")
  console.log("Simulates: Token.estimate(JSON.stringify(msgs)) in compaction.ts:241")
  console.log("This is the MOST LIKELY trigger for the crash.\n")

  // Realistic session: many turns, each with several tool calls producing ~20-50KB output
  const session = buildSession({
    turnCount: 50 * sizeMultiplier,
    toolCallsPerTurn: 5,
    toolOutputSizeBytes: 30_000, // ~30KB per tool output
  })

  console.log(`Built session: ${session.messages.length} messages, ${50 * sizeMultiplier} turns x 5 tools x 30KB`)
  logMemory("before-stringify")

  // This matches the compaction path: convert all messages to a flat array
  // and JSON.stringify the entire thing
  const allParts = session.messages.flatMap((msg) => msg.parts)
  console.log(`Total parts: ${allParts.length}`)

  const startTime = performance.now()
  const json = JSON.stringify(session.messages)
  const elapsed = performance.now() - startTime

  console.log(`JSON.stringify produced: ${formatBytes(json.length)} in ${elapsed.toFixed(0)}ms`)
  logMemory("after-stringify")

  // In opencode, this string is then passed to Token.estimate() which
  // counts tokens. The string itself is the memory pressure point.
  return json.length
}

/**
 * Scenario 2: SSE Event streaming
 *
 * Reproduces: packages/opencode/src/server/routes/instance/event.ts:70
 *   q.push(JSON.stringify(event))
 *
 * And: packages/opencode/src/server/routes/global.ts:132
 *   q.push(JSON.stringify(event))
 *
 * Each event is serialized individually, but rapid accumulation of
 * serialized strings can stress memory.
 */
function scenarioEvent(sizeMultiplier: number) {
  console.log("\n=== Scenario: SSE Event Streaming ===")
  console.log("Simulates: q.push(JSON.stringify(event)) in event.ts:70\n")

  const sessionID = makeSessionID()
  const eventCount = 500 * sizeMultiplier
  const serializedEvents: string[] = []

  console.log(`Generating ${eventCount} events with large tool parts...`)
  logMemory("before-events")

  for (let i = 0; i < eventCount; i++) {
    // Simulate a message.part.updated event with a large tool part
    const event = {
      type: "message.part.updated",
      properties: {
        sessionID,
        part: makeToolPart(i, i, 20_000), // ~20KB per tool output
        time: Date.now(),
      },
    }

    // This is what event.ts does: serialize each event
    serializedEvents.push(JSON.stringify(event))
  }

  const totalSize = serializedEvents.reduce((sum, s) => sum + s.length, 0)
  console.log(`Total serialized event data: ${formatBytes(totalSize)} across ${eventCount} events`)
  logMemory("after-events")

  return totalSize
}

/**
 * Scenario 3: Session prompt response
 *
 * Reproduces: packages/opencode/src/server/routes/instance/session.ts:895
 *   void stream.write(JSON.stringify(msg))
 *
 * A single prompt response with many tool calls, each producing large output.
 */
function scenarioPrompt(sizeMultiplier: number) {
  console.log("\n=== Scenario: Session Prompt Response ===")
  console.log("Simulates: stream.write(JSON.stringify(msg)) in session.ts:895\n")

  const sessionID = makeSessionID()

  // Single message with many tool calls - this is what the prompt response contains
  const msg = makeAssistantMessage(sessionID, 1, 30 * sizeMultiplier, 50_000)

  console.log(`Built message with ${msg.parts.length} parts (${30 * sizeMultiplier} tool calls x 50KB)`)
  logMemory("before-stringify")

  const startTime = performance.now()
  const json = JSON.stringify(msg)
  const elapsed = performance.now() - startTime

  console.log(`JSON.stringify produced: ${formatBytes(json.length)} in ${elapsed.toFixed(0)}ms`)
  logMemory("after-stringify")

  return json.length
}

/**
 * Scenario 4: Storage write with pretty-printing
 *
 * Reproduces: packages/opencode/src/storage/storage.ts:167
 *   yield* fs.writeWithDirs(next, JSON.stringify(message, null, 2))
 *
 * Pretty-printing adds ~30-50% more whitespace to the output.
 */
function scenarioStorage(sizeMultiplier: number) {
  console.log("\n=== Scenario: Storage Write (Pretty-Print) ===")
  console.log("Simulates: JSON.stringify(message, null, 2) in storage.ts:167\n")

  const sessionID = makeSessionID()
  const msg = makeAssistantMessage(sessionID, 1, 20 * sizeMultiplier, 40_000)

  console.log(`Built message with ${msg.parts.length} parts for storage`)
  logMemory("before-stringify")

  // Pretty-print adds significant whitespace
  const startTime = performance.now()
  const json = JSON.stringify(msg, null, 2)
  const elapsed = performance.now() - startTime

  console.log(`JSON.stringify (pretty) produced: ${formatBytes(json.length)} in ${elapsed.toFixed(0)}ms`)
  logMemory("after-stringify")

  // Compare with compact form
  const compact = JSON.stringify(msg)
  const overhead = ((json.length - compact.length) / compact.length * 100).toFixed(1)
  console.log(`Pretty-print overhead: +${overhead}% (compact: ${formatBytes(compact.length)})`)

  return json.length
}

/**
 * Scenario 5: Progressive stress test
 *
 * Progressively increases JSON.stringify payload size until crash or limit.
 * This is the most reliable way to reproduce the crash on Windows.
 */
function scenarioStress(sizeMultiplier: number) {
  console.log("\n=== Scenario: Progressive Stress Test ===")
  console.log("Progressively increases payload size until crash or limit.\n")

  const sizes = [1, 2, 5, 10, 20, 50, 100, 200, 500].map((x) => x * sizeMultiplier)

  for (const turns of sizes) {
    console.log(`\n--- Attempting ${turns} turns x 5 tools x 50KB ---`)
    logMemory("before")

    const session = buildSession({
      turnCount: turns,
      toolCallsPerTurn: 5,
      toolOutputSizeBytes: 50_000,
    })

    const estimatedRawSize = turns * 5 * 50_000
    console.log(`Estimated raw data: ${formatBytes(estimatedRawSize)}`)

    const startTime = performance.now()
    const json = JSON.stringify(session.messages)
    const elapsed = performance.now() - startTime

    console.log(`JSON.stringify: ${formatBytes(json.length)} in ${elapsed.toFixed(0)}ms`)
    logMemory("after")

    // Force GC if available
    if (typeof Bun !== "undefined" && Bun.gc) {
      Bun.gc(true)
      console.log("  (forced GC)")
    }
  }
}

// --- Main ---

const scenario = process.argv[2] || "all"
const sizeMultiplier = Number(process.argv[3]) || 1

console.log("=".repeat(70))
console.log("Bun bmalloc Crash Reproduction Script")
console.log("=".repeat(70))
console.log(`Scenario: ${scenario}`)
console.log(`Size multiplier: ${sizeMultiplier}x`)
console.log(`Platform: ${process.platform} ${process.arch}`)
console.log(`Runtime: ${typeof Bun !== "undefined" ? `Bun v${Bun.version}` : `Node.js ${process.version}`}`)
logMemory("startup")

const scenarios: Record<string, (m: number) => number | void> = {
  compaction: scenarioCompaction,
  event: scenarioEvent,
  prompt: scenarioPrompt,
  storage: scenarioStorage,
  stress: scenarioStress,
}

if (scenario === "all") {
  for (const [name, fn] of Object.entries(scenarios)) {
    console.log(`\n${"#".repeat(70)}`)
    fn(sizeMultiplier)
  }
} else if (scenario in scenarios) {
  scenarios[scenario](sizeMultiplier)
} else {
  console.error(`Unknown scenario: ${scenario}`)
  console.error(`Available: ${Object.keys(scenarios).join(", ")}, all`)
  process.exit(1)
}

console.log("\n" + "=".repeat(70))
console.log("If this script completed without crashing, increase sizeMultiplier:")
console.log(`  bun run specs/crash-analysis/repro-crash.ts ${scenario} ${sizeMultiplier * 5}`)
console.log("")
console.log("On Windows with limited memory/pagefile, the crash occurs when")
console.log("JSON.stringify's internal StringBuilder buffer grows large enough")
console.log("that bmalloc's VirtualAlloc(MEM_COMMIT) fails.")
console.log("=".repeat(70))
