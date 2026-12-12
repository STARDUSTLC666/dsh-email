import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const root = mkdtempSync(join(tmpdir(), 'email-settings-backend-test-'))
process.env.DSH_HOME = root
process.once('exit', () => rmSync(root, { recursive: true, force: true }))
