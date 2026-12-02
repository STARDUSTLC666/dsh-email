import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveEmailSettings } from '../lib/config.js'
import { GoogleOAuth, GOOGLE_CALLBACK_PATH } from '../lib/google-oauth.js'

const user = 'fixture@example.test'
const clientId = 'fixture-owned.apps.googleusercontent.com'
const store = { version:1, accounts:{} }
function account(shared, local) {
  return resolveEmailSettings({ ...shared, accounts: { work: { provider:'gmail', authKind:'oauth2', user, ...local } } }).accounts.get('work')
}

test('Google always requires the configured desktop app, including for preview configurations', async t => {
  const auth=new GoogleOAuth({ read:()=>store, write:()=>assert.fail('no token expected') })
  t.after(()=>auth.dispose())
  for (const oauthFlow of [undefined,'browser','thunderbird']) {
    const row=account({oauthFlow}, {})
    assert.equal(row.clientId,undefined)
    assert.equal(row.clientSecret,undefined)
    assert.equal(row.oauthFlow,undefined)
    await assert.rejects(auth.start('work',row),/Google Desktop app client ID/)
  }
})

test('browser sign-in uses the configured Google registration and fixed Google callback', async t => {
  const auth=new GoogleOAuth({read:()=>store,write:()=>assert.fail('no token expected')})
  t.after(()=>auth.dispose())
  const cfg=account({clientId,oauthFlow:'browser'}, {})
  const start=await auth.start('work',cfg)
  const url=new URL(start.url)
  assert.equal(url.searchParams.get('client_id'),clientId)
  assert.equal(new URL(url.searchParams.get('redirect_uri')).pathname,GOOGLE_CALLBACK_PATH)
  assert.equal(url.searchParams.has('client_secret'),false)
})

test('an account override cannot inherit another Google registration’s secret', () => {
  const shared={clientId:'first-app.apps.googleusercontent.com',clientSecret:'fixture-only'}
  assert.equal(account(shared,{}).clientSecret,shared.clientSecret)
  assert.equal(account(shared,{clientId}).clientSecret,undefined)
})
