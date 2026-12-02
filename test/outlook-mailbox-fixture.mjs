import assert from 'node:assert/strict'
import { ImapFlow } from 'imapflow'

// Exercise the production selector and token checks without contacting Microsoft.
export function mockOutlookMailbox(t, check) {
  return t.mock.method(ImapFlow.prototype, 'connect', async function () {
    assert.equal(this.options.host, 'outlook.office365.com')
    assert.equal(this.options.secure, true)
    assert.equal(this.options.verifyOnly, true)
    assert.equal(this.options.tls.rejectUnauthorized, true)
    assert.ok(this.options.auth.accessToken)
    if (check) await check(this.options.auth)
    this.authenticated = this.options.auth.user
  })
}
