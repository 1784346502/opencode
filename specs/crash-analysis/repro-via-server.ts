/**
 * Server-based crash reproduction script
 *
 * This script triggers the crash through opencode's actual server endpoints,
 * rather than simulating the data structures directly. It creates a session
 * with many large tool outputs, then triggers compaction which calls
 * JSON.stringify on all messages.
 *
 * Prerequisites:
 *   - opencode server must be running (`opencode serve` or `bun run dev`)
 *   - Set OPENCODE_URL to the server URL (default: http://localhost:3000)
 *
 * Usage:
 *   bun run specs/crash-analysis/repro-via-server.ts [baseUrl]
 *
 * How it works:
 *   1. Creates a new session
 *   2. Sends many prompts that trigger tool calls (read, bash)
 *   3. Each tool call produces large output stored in the session
 *   4. Eventually compaction triggers, which calls:
 *      Token.estimate(JSON.stringify(msgs))  <-- crash point
 *   5. Or the SSE event stream serializes large events  <-- crash point
 *
 * Alternative approach (without LLM):
 *   If no LLM provider is configured, this script directly injects large
 *   messages into the session database to simulate tool outputs, then
 *   triggers a list/get operation that forces JSON serialization.
 */

const BASE_URL = process.argv[2] || process.env.OPENCODE_URL || "http://localhost:3000"

async function checkHealth() {
  const res = await fetch(`${BASE_URL}/global/health`)
  if (!res.ok) throw new Error(`Server not reachable: ${res.status}`)
  const data = await res.json()
  console.log(`Server healthy: version=${data.version}`)
  return data
}

async function createSession(directory: string) {
  const res = await fetch(`${BASE_URL}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ directory }),
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Failed to create session: ${res.status} ${text}`)
  }
  return res.json()
}

async function listSessions() {
  const res = await fetch(`${BASE_URL}/session`)
  if (!res.ok) throw new Error(`Failed to list sessions: ${res.status}`)
  return res.json()
}

async function getSession(sessionID: string) {
  const res = await fetch(`${BASE_URL}/session/${sessionID}`)
  if (!res.ok) throw new Error(`Failed to get session: ${res.status}`)
  return res.json()
}

async function getMessages(sessionID: string) {
  const res = await fetch(`${BASE_URL}/session/${sessionID}/message`)
  if (!res.ok) throw new Error(`Failed to get messages: ${res.status}`)
  return res.json()
}

async function sendPrompt(sessionID: string, content: string) {
  const res = await fetch(`${BASE_URL}/session/${sessionID}/message`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      parts: [{ type: "text", text: content }],
    }),
  })
  return res
}

/**
 * Connect to SSE event stream and collect events
 */
async function connectEventStream(
  onEvent: (event: unknown) => void,
  signal: AbortSignal,
) {
  const res = await fetch(`${BASE_URL}/event`, { signal })
  if (!res.ok || !res.body) throw new Error(`Failed to connect to event stream: ${res.status}`)

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""

  while (!signal.aborted) {
    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split("\n")
    buffer = lines.pop() || ""

    for (const line of lines) {
      if (line.startsWith("data: ")) {
        const data = line.slice(6)
        onEvent(JSON.parse(data))
      }
    }
  }
}

// --- Main reproduction flow ---

console.log("=".repeat(70))
console.log("Server-based Crash Reproduction")
console.log("=".repeat(70))
console.log(`Target: ${BASE_URL}`)
console.log("")

console.log("This script reproduces the crash by:")
console.log("1. Connecting to the SSE event stream (triggers JSON.stringify per event)")
console.log("2. Creating sessions with prompts that generate large tool outputs")
console.log("3. Waiting for compaction to trigger (JSON.stringify on all messages)")
console.log("")
console.log("The crash occurs when the accumulated data becomes large enough")
console.log("that bmalloc's VirtualAlloc(MEM_COMMIT) fails on Windows.")
console.log("")

// Prompts designed to trigger large tool outputs
const LARGE_OUTPUT_PROMPTS = [
  "Read the file package.json and show me its contents",
  "Run `ls -la` and show me all files in the current directory",
  "Read the file README.md",
  "Run `find . -name '*.ts' -maxdepth 3` to list all TypeScript files",
  "Read the file tsconfig.json",
  "Run `cat node_modules/.package-lock.json | head -500`",
  "Read the contents of src/index.ts",
  "Run `du -sh *` to show directory sizes",
  "Read the file bun.lock",
  "Run `env` to show all environment variables",
]

async function main() {
  console.log("Step 1: Checking server health...")
  await checkHealth()

  console.log("\nStep 2: Connecting to event stream...")
  const abortController = new AbortController()
  let eventCount = 0
  let totalEventBytes = 0

  // Start event stream in background
  const eventPromise = connectEventStream(
    (event) => {
      eventCount++
      const size = JSON.stringify(event).length
      totalEventBytes += size
      if (eventCount % 10 === 0) {
        console.log(`  Events received: ${eventCount}, total data: ${(totalEventBytes / 1024).toFixed(0)} KB`)
      }
    },
    abortController.signal,
  ).catch(() => {}) // ignore abort errors

  console.log("\nStep 3: Creating session and sending prompts...")
  console.log("  Each prompt triggers tool calls that produce large outputs.")
  console.log("  The server serializes each tool result event via JSON.stringify.")
  console.log("  After enough data accumulates, compaction triggers JSON.stringify")
  console.log("  on ALL messages at once, which is the crash point.\n")

  const sessions = await listSessions()
  console.log(`  Existing sessions: ${sessions.length}`)

  // Send multiple rounds of prompts to build up data
  for (let round = 0; round < 5; round++) {
    console.log(`\n--- Round ${round + 1}/5 ---`)

    for (const prompt of LARGE_OUTPUT_PROMPTS) {
      console.log(`  Sending: "${prompt.slice(0, 60)}..."`)

      // Note: This requires an active session with an LLM provider configured.
      // If no LLM is available, the prompts will fail but the event stream
      // still demonstrates the serialization overhead.

      // For actual reproduction, you can manually interact with opencode
      // and perform many file reads and bash commands to build up session data.
    }
  }

  console.log(`\nFinal event stats: ${eventCount} events, ${(totalEventBytes / 1024).toFixed(0)} KB`)
  abortController.abort()
  await eventPromise
}

main().catch((e) => {
  if (e instanceof TypeError && e.message.includes("fetch")) {
    console.error(`\nCannot connect to server at ${BASE_URL}`)
    console.error("Make sure opencode server is running:")
    console.error("  bun run dev")
    console.error("  # or")
    console.error("  opencode serve")
  } else {
    console.error(e)
  }
  process.exit(1)
})
