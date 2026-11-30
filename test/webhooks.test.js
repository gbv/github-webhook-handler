import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import request from "supertest"

const repository = "gbv/test"
const secret = "test-secret"
const originalDirectory = process.cwd()

let app, arrayLast, marker, testDirectory

function webhook({ event, payload = {}, repo = repository, key = secret, signed = true }) {
  const body = JSON.stringify({ repository: { full_name: repo }, ...payload })
  const req = request(app)
    .post("/")
    .set("Content-Type", "application/json")
    .set("X-GitHub-Event", event)
  if (signed) {
    const signature = crypto.createHmac("sha1", key).update(body).digest("hex")
    req.set("X-Hub-Signature", `sha1=${signature}`)
  }
  return req.send(body)
}

async function withoutCommand(req) {
  const response = await req
  await delay(100)
  await assert.rejects(fs.access(marker), { code: "ENOENT" })
  return response
}

async function waitForCommand(file = marker) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await fs.access(file)
      return
    } catch (error) {
      await delay(25)
    }
  }
  assert.fail("Command was not executed")
}

before(async () => {
  testDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "github-webhook-handler-test-"))
  marker = path.join(testDirectory, "command-ran")
  arrayLast = path.join(testDirectory, "array-last")
  const common = {
    path: testDirectory,
    command: "node -e \"require('node:fs').writeFileSync('command-ran', '')\"",
  }
  const config = {
    secret,
    verbosity: "none",
    webhooks: [
      // Standard matching rule.
      { ...common, repository, event: "push", ref: "refs/heads/main" },
      // Same repository with independent secrets.
      { ...common, repository: "gbv/multiple", event: "push", secret: "first-secret" },
      { ...common, repository: "gbv/multiple", event: "workflow_run", secret: "second-secret" },
      // Command arrays stop after the first failure.
      {
        ...common,
        repository: "gbv/commands",
        event: "push",
        verbosity: "error",
        command: [
          common.command,
          "node -e \"process.exit(1)\"",
          "node -e \"require('node:fs').writeFileSync('array-last', '')\"",
        ],
      },
      // Repository matching can use a custom filter instead of a shortcut.
      {
        ...common,
        filter: {
          "body.repository.full_name": "gbv/custom",
          "headers.x-github-event": "release",
        },
        secret: "custom-secret",
      },
      // skipValidation applies only when this rule itself matches.
      { ...common, repository: "gbv/skip", event: "push", skipValidation: true },
    ],
  }
  await fs.writeFile(path.join(testDirectory, "config.json"), JSON.stringify(config))
  process.chdir(testDirectory)
  try {
    ({ app } = await import("../index.js"))
  } finally {
    process.chdir(originalDirectory)
  }
})

beforeEach(() => Promise.all([marker, arrayLast].map(file => fs.rm(file, { force: true }))))
after(() => fs.rm(testDirectory, { recursive: true, force: true }))

describe("POST /", () => {
  it("accepts matching events", async () => {
    const response = await webhook({ event: "push", payload: { ref: "refs/heads/main" } })
    assert.equal(response.status, 200)
    await waitForCommand()
  })

  it("runs command arrays sequentially and stops after a failure", async () => {
    const errors = []
    const originalError = console.error
    console.error = (...message) => errors.push(message.join(" "))
    try {
      const response = await webhook({ event: "push", repo: "gbv/commands" })
      assert.equal(response.status, 200)
      await waitForCommand()
      await delay(100)
      await assert.rejects(fs.access(arrayLast), { code: "ENOENT" })
      assert.ok(errors.join("\n").includes("Command failed: node -e \"process.exit(1)\" with exit code 1."))
    } finally {
      console.error = originalError
    }
  })

  it("ignores authenticated unmatched events", async () => {
    const response = await withoutCommand(webhook({ event: "issues" }))
    assert.equal(response.status, 204)
    assert.equal(response.text, "")
  })

  it("rejects unauthenticated unmatched events", async () => {
    const invalid = await withoutCommand(webhook({ event: "issues", key: "wrong" }))
    const missing = await withoutCommand(webhook({ event: "issues", signed: false }))
    const unrelatedSkip = await withoutCommand(webhook({ event: "issues", repo: "gbv/skip", signed: false }))
    assert.equal(invalid.status, 403)
    assert.equal(missing.status, 403)
    assert.equal(unrelatedSkip.status, 403)
  })

  it("preserves request errors", async () => {
    const unknown = await withoutCommand(webhook({ event: "issues", repo: "gbv/unknown" }))
    const malformed = await withoutCommand(request(app)
      .post("/")
      .set("Content-Type", "application/json")
      .send("{"))
    assert.equal(unknown.status, 404)
    assert.equal(malformed.status, 400)
  })

  it("supports multiple secrets and custom repository filters", async () => {
    const multiple = await withoutCommand(webhook({
      event: "release",
      repo: "gbv/multiple",
      key: "second-secret",
    }))
    const custom = await withoutCommand(webhook({
      event: "push",
      repo: "gbv/custom",
      key: "custom-secret",
    }))
    assert.equal(multiple.status, 204)
    assert.equal(custom.status, 204)
  })

  it("preserves ping behavior", async () => {
    const response = await withoutCommand(webhook({ event: "ping", signed: false }))
    assert.equal(response.status, 200)
    assert.match(response.text, /Warning: Verification failed/)
  })
})
