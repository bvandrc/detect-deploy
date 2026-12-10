/**
 * Runs the built bundle the way a runner does -- as a subprocess fed INPUT_*
 * environment variables -- and asserts on its annotations and step outputs.
 *
 * Testing dist/ rather than src/ means these cover the artifact that actually
 * ships.
 *
 *   npm run build && npm test
 *
 * The Actions cache is unreachable outside a workflow, so the action skips it
 * (isFeatureAvailable) and reads the recorded hash straight off disk. Seeding
 * that file is what lets these tests cover the cache-hit paths.
 */

import assert from 'node:assert/strict'
import { type ExecFileException, execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ACTION = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'dist',
  'index.js'
)

// Loopback rather than localhost: it can't resolve to IPv6 on some machines
// while the server listens on IPv4, and it keeps the tests off the network.
const HOST = '127.0.0.1'

const buildHash = (body: string): string =>
  createHash('sha256').update(Buffer.from(body)).digest('hex')

const openServers: { close: () => Promise<void> }[] = []

/**
 * A server whose body can change after a set number of requests, so a deploy
 * landing mid-poll is deterministic instead of timing-dependent.
 */
const createTestServer = async ({
  body,
  changeAfter = null,
  nextBody = null,
  status = 200,
}: {
  body: string
  /** Serve `nextBody` once this many requests have been answered. */
  changeAfter?: number | null
  nextBody?: string | null
  status?: number
}): Promise<{
  url: string
  redirectUrl: string
  readonly requests: number
  close: () => Promise<void>
}> => {
  let requests = 0
  let current = body
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(301, { Location: '/' })
      res.end()
      return
    }
    requests += 1
    if (changeAfter !== null && requests > changeAfter && nextBody !== null)
      current = nextBody
    res.writeHead(status, { 'Content-Type': 'text/html' })
    res.end(current)
  })
  await new Promise<void>((resolve) => server.listen(0, HOST, resolve))
  const { port } = server.address() as AddressInfo
  const origin = `http://${HOST}:${port}`
  const testServer = {
    url: `${origin}/`,
    redirectUrl: `${origin}/redirect`,
    get requests() {
      return requests
    },
    close: () =>
      new Promise<void>((resolve) => void server.close(() => resolve())),
  }
  openServers.push(testServer)
  return testServer
}

// Cleanup is uniform, so it belongs in a hook; construction is not -- every
// test needs a differently configured server -- so it stays in the test body.
// A hook also closes the server when an assertion throws, which a trailing
// close() in the test would not.
afterEach(async () => {
  await Promise.all(openServers.splice(0).map((s) => s.close()))
})

/** Parses the `key<<delim\nvalue\ndelim` format core.setOutput writes. */
const getOutputs = (text: string): Record<string, string> => {
  const outputs: Record<string, string> = {}
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const match = /^([^<]+)<<(.+)$/.exec(lines[i] ?? '')
    if (!match) continue
    const key = match[1] as string
    const delimiter = match[2] as string
    const value: string[] = []
    while (++i < lines.length && lines[i] !== delimiter)
      value.push(lines[i] as string)
    outputs[key] = value.join('\n')
  }
  return outputs
}

const runAction = async ({
  url,
  maxSeconds = 0,
  interval = 0,
  assumeDeployed = true,
  recordedHash = null,
}: {
  /** Omitted entirely when undefined, to exercise the missing-input path. */
  url?: string | undefined
  maxSeconds?: number | string
  interval?: number | string
  assumeDeployed?: boolean | string
  recordedHash?: string | null
} = {}): Promise<{
  code: number
  stdout: string
  stderr: string
  outputs: Record<string, string>
  /** The hash left on disk for the next run, or null if none was written. */
  recorded: string | null
  annotations: string[]
}> => {
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'detect-test-'))
  const outputFile = path.join(runnerTemp, 'github-output')
  fs.writeFileSync(outputFile, '')

  const stateDir = path.join(runnerTemp, 'detect-deploy')
  const stateFile = path.join(stateDir, 'hash')
  if (recordedHash !== null) {
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(stateFile, `${recordedHash}\n`)
  }

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    RUNNER_TEMP: runnerTemp,
    GITHUB_OUTPUT: outputFile,
    GITHUB_RUN_ID: '1',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_JOB: 'test',
    'INPUT_MAX-SECONDS': String(maxSeconds),
    'INPUT_INTERVAL-SECONDS': String(interval),
    'INPUT_ASSUME-DEPLOYED-ON-FIRST-RUN': String(assumeDeployed),
  }
  if (url !== undefined) env.INPUT_URL = url

  const result = await new Promise<{
    code: number
    stdout: string
    stderr: string
  }>((resolve) => {
    execFile(
      process.execPath,
      [ACTION],
      { env },
      (error: ExecFileException | null, stdout: string, stderr: string) => {
        resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr })
      }
    )
  })

  return {
    ...result,
    outputs: getOutputs(fs.readFileSync(outputFile, 'utf8')),
    recorded: fs.existsSync(stateFile)
      ? fs.readFileSync(stateFile, 'utf8').trim()
      : null,
    annotations: result.stdout
      .split('\n')
      .filter((l) => /^::(notice|warning|error)::/.test(l)),
  }
}

// The runner reads action.yml and passes the result in as INPUT_*; the action
// never sees the default itself. So runAction hardcodes a stand-in, and this
// keeps that stand-in honest -- otherwise every test above could be exercising
// a default the action doesn't actually ship.
test('the harness default matches the one declared in action.yml', () => {
  const actionYml = fs.readFileSync(
    path.join(import.meta.dirname, '..', 'action.yml'),
    'utf8'
  )
  const declared = actionYml
    .split('assume-deployed-on-first-run:')[1]
    ?.match(/^\s+default: '(true|false)'$/m)?.[1]
  assert.equal(
    declared,
    'true',
    'action.yml default changed; update runAction and the tests that rely on it'
  )
})

test('first run baselines against the live page and records its hash', async () => {
  const server = await createTestServer({ body: '<html>a</html>' })
  const run = await runAction({ url: server.url, assumeDeployed: false })
  assert.partialDeepStrictEqual(run, {
    outputs: { deployed: 'false' },
    recorded: buildHash('<html>a</html>'),
  })
  assert.match(run.stdout, /No hash recorded/)
  assert.match(run.stdout, /Baseline \(live\)/)
})

test('a deploy that landed before the run started is detected on attempt 1', async () => {
  const server = await createTestServer({ body: '<html>new</html>' })
  const run = await runAction({
    url: server.url,
    recordedHash: buildHash('<html>old</html>'),
  })
  assert.partialDeepStrictEqual(run, {
    outputs: { deployed: 'true' },
    recorded: buildHash('<html>new</html>'),
  })
  assert.match(run.stdout, /Baseline \(cache\)/)
  assert.match(run.stdout, /Attempt 1: new deploy detected/)
})

test('a zero budget makes exactly one request and does not wait', async () => {
  const server = await createTestServer({ body: '<html>same</html>' })
  const run = await runAction({
    url: server.url,
    maxSeconds: 0,
    interval: 60,
    recordedHash: buildHash('<html>same</html>'),
  })
  assert.equal(run.outputs.deployed, 'false')
  assert.equal(server.requests, 1, 'should not poll past a spent budget')
  assert.match(run.stdout, /No new deploy detected within 0 seconds/)
})

// Real seconds, because the whole point of the budget is wall-clock: with an
// interval of 0 the attempt count would just track how fast the loop spins.
test('polling stops once the budget is spent, rather than at a fixed count', async () => {
  const server = await createTestServer({ body: '<html>same</html>' })
  const run = await runAction({
    url: server.url,
    maxSeconds: 2,
    interval: 1,
    recordedHash: buildHash('<html>same</html>'),
  })
  assert.equal(run.outputs.deployed, 'false')
  // t=0 and t=1; a third would start at t=2, which is not inside the budget.
  assert.equal(server.requests, 2)
  assert.match(run.stdout, /Polling for up to 2s, every 1s\./)
  assert.match(run.stdout, /No new deploy detected within 2 seconds/)
})

test('a deploy landing mid-poll is detected on the attempt it appears', async () => {
  const server = await createTestServer({
    body: '<html>old</html>',
    changeAfter: 2,
    nextBody: '<html>new</html>',
  })
  const run = await runAction({
    url: server.url,
    maxSeconds: 10,
    interval: 1,
    recordedHash: buildHash('<html>old</html>'),
  })
  assert.equal(run.outputs.deployed, 'true')
  assert.match(run.stdout, /Attempt 3: new deploy detected/)
})

test('the baseline and the poll hash identically, so nothing reports a false change', async () => {
  // Would fail if the two were ever computed by different code paths.
  const server = await createTestServer({ body: '<html>stable</html>' })
  const run = await runAction({
    url: server.url,
    maxSeconds: 1,
    interval: 1,
    assumeDeployed: false,
  })
  assert.equal(run.outputs.deployed, 'false')
  assert.doesNotMatch(run.stdout, /Attempt \d+: new deploy detected/)
})

test('a malformed recorded hash is discarded rather than used as a baseline', async () => {
  const server = await createTestServer({ body: '<html>a</html>' })
  const run = await runAction({
    url: server.url,
    recordedHash: 'not-a-digest',
    assumeDeployed: false,
  })
  assert.ok(
    run.annotations.some((a) => a.startsWith('::warning::Discarding malformed'))
  )
  assert.match(run.stdout, /Baseline \(live\)/)
  assert.equal(run.outputs.deployed, 'false')
})

test('assume-deployed-on-first-run reports true without polling, but still records', async () => {
  const server = await createTestServer({ body: '<html>a</html>' })
  const run = await runAction({ url: server.url, assumeDeployed: true })
  assert.partialDeepStrictEqual(run, {
    outputs: { deployed: 'true' },
    recorded: buildHash('<html>a</html>'),
  })
  assert.equal(
    server.requests,
    1,
    'should fetch once to seed the baseline, then stop'
  )
  assert.doesNotMatch(run.stdout, /Attempt/)
})

test('assume-deployed-on-first-run does not short-circuit once a hash exists', async () => {
  const server = await createTestServer({ body: '<html>same</html>' })
  const run = await runAction({
    url: server.url,
    assumeDeployed: true,
    recordedHash: buildHash('<html>same</html>'),
  })
  assert.equal(run.outputs.deployed, 'false')
  assert.match(run.stdout, /Attempt 1/)
})

test('failed requests count as unchanged rather than as a deploy', async () => {
  const server = await createTestServer({ body: 'missing', status: 404 })
  const run = await runAction({
    url: server.url,
    recordedHash: buildHash('<html>old</html>'),
  })
  assert.equal(
    run.outputs.deployed,
    'false',
    'a broken site must not look like a deploy'
  )
  assert.match(run.stdout, /request failed \(HTTP 404\)/)
})

test('redirects are followed instead of hashing an empty redirect body', async () => {
  const server = await createTestServer({ body: '<html>target</html>' })
  const run = await runAction({ url: server.redirectUrl })
  assert.equal(run.recorded, buildHash('<html>target</html>'))
})

test('an unreachable url with no recorded hash fails the step', async () => {
  // Port 1 is reserved and never listening, so the connection fails outright.
  const run = await runAction({ url: `http://${HOST}:1/nothing` })
  assert.equal(run.code, 1)
  assert.ok(
    run.annotations.some((a) =>
      a.startsWith('::error::Failed to compute a checksum')
    )
  )
})

test('a bad max-seconds fails with one annotation, not an unhandled stack', async () => {
  const server = await createTestServer({ body: 'x' })
  const { code, annotations } = await runAction({
    url: server.url,
    maxSeconds: 'abc',
  })
  // Whole, not partial: the point is that exactly one annotation is written.
  assert.deepEqual(
    { code, annotations },
    {
      code: 1,
      annotations: [
        "::error::max-seconds must be a non-negative integer, got 'abc'.",
      ],
    }
  )
})

test('a bad boolean input fails the step', async () => {
  const server = await createTestServer({ body: 'x' })
  const run = await runAction({ url: server.url, assumeDeployed: 'yes' })
  assert.equal(run.code, 1)
  assert.ok(run.annotations.some((a) => a.startsWith('::error::')))
})

test('a missing url fails the step', async () => {
  const run = await runAction({ url: undefined })
  assert.equal(run.code, 1)
  assert.ok(
    run.annotations.some((a) =>
      a.includes('Input required and not supplied: url')
    )
  )
})
