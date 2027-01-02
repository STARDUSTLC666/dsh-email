import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { buildReplyMessage } from '../lib/mail-client.js'

function mountDraftWorkbench({ initialDrafts, onDeleteMany, onList, onAction, cached = null, language = 'en' } = {}) {
  const source = readFileSync(new URL('../templates/panels/drafts.js', import.meta.url), 'utf8')
    .replace('let draftUiCache = null;', `let draftUiCache = ${cached ? JSON.stringify(cached) : 'null'};`)
    .replace('async function draftApi(', 'async function _unusedDraftApi(') + '\nthis.DraftWorkbench = DraftWorkbench;'

  let drafts = structuredClone(initialDrafts)
  let props = { active: true, defaultAccount: 'default', composeRequest: null, onComposeFinished() {} }
  const slots = []
  const pendingUpdates = []
  const effects = []
  const calls = []
  let cursor = 0
  let dirty = false
  let view = null
  let selectAllInput = { indeterminate: false }
  let mountedSelectAll = false

  const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) })
  const useState = initial => {
    const index = cursor++
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
    return [slots[index], value => {
      pendingUpdates.push({ index, value })
      dirty = true
    }]
  }
  const useRef = initial => {
    const index = cursor++
    return slots[index] ??= { current: initial }
  }
  const useEffect = (fn, deps) => {
    const index = cursor++
    const previous = slots[index]
    if (!previous || !deps || deps.some((value, n) => !Object.is(value, previous.deps?.[n]))) {
      previous?.cleanup?.()
      slots[index] = { deps }
      effects.push(() => { slots[index].cleanup = fn() })
    }
  }
  const W = new Proxy({}, { get: (_target, key) => String(key) })
  const css = new Proxy({}, { get: (_target, key) => String(key) })

  const sandbox = {
    h,
    W,
    React: { Fragment: 'Fragment', useId: () => 'draft-id', useMemo: fn => fn() },
    useState,
    useRef,
    useEffect,
    AbortController,
    TextEncoder,
    setTimeout: fn => ({ fn }),
    clearTimeout() {},
    window: { addEventListener() {}, removeEventListener() {} },
    __stardustUpdatesGuard() {},
    useContactBook() {},
    contactLabelOf: value => value,
    formatDate: value => value,
    emailUi: { richEmailBody: () => ({ nodes: [], images: [] }) },
    renderMailNodes: () => null,
    RecipientField: 'RecipientField',
    dt: (zh, en) => language === 'zh' ? zh : en,
    uiLanguage: () => language,
    t: key => key,
    emailError: err => err instanceof Error ? err.message : String(err),
    clsx: (...values) => values.filter(Boolean).join(' '),
    draftCss: css,
    mailCss: css,
    uiCss: css,
    async draftApi(action, payload = {}, upload) {
      calls.push({ action, payload, upload })
      const overridden = await onAction?.(action, payload, upload, drafts)
      if (overridden !== undefined) return overridden
      if (action === 'list') {
        if (onList) return await onList(drafts)
        return { drafts: structuredClone(drafts), accounts: ['default'], attachmentLimits: {}, attachmentLimit: 20 * 1024 * 1024 }
      }
      if (action === 'rules') return { accounts: ['default'], revision: 1, policies: {} }
      if (action === 'create') {
        const created = makeDraft(drafts.length + 100)
        drafts = [created, ...drafts]
        return structuredClone(created)
      }
      if (['get', 'update', 'upload', 'preview'].includes(action)) {
        const draft = drafts.find(value => value.id === payload.id)
        if (!draft) throw new Error('draft missing')
        if (payload.revision !== undefined && draft.revision !== payload.revision) throw new Error('draft revision conflict')
        if (action === 'get') return structuredClone(payload.checkAttachments ? {
          ...draft,
          attachmentCount: draft.attachments.length,
          attachmentSize: draft.attachments.reduce((sum, file) => sum + (file.size || 0), 0),
          attachmentLimit: 20 * 1024 * 1024,
        } : draft)
        if (action === 'update') {
          const { id, revision, attachments, ...fields } = payload
          Object.assign(draft, fields)
          draft.attachments = draft.attachments.filter(file => attachments.includes(file.id))
          draft.revision++
          return structuredClone(draft)
        }
        if (action === 'upload') {
          draft.attachments.push({ id: 'file-' + (draft.attachments.length + 1), filename: upload.name, size: upload.size })
          draft.revision++
          return structuredClone(draft)
        }
        return {
          id: 'preview-' + draft.revision, draft: structuredClone(draft),
          from: { address: 'sender@example.test', name: '' },
          matching: { blocked: false, rows: [] }, attachments: structuredClone(draft.attachments),
        }
      }
      if (action === 'deleteMany') {
        if (onDeleteMany) {
          const result = await onDeleteMany(payload, next => { drafts = next }, drafts)
          return result
        }
        const removed = payload.items.map(item => item.id)
        const removedSet = new Set(removed)
        drafts = drafts.filter(d => !removedSet.has(d.id))
        return { removed, skipped: [] }
      }
      throw new Error('Unexpected action: ' + action)
    },
  }
  runInNewContext(source, sandbox)

  function findAll(node, predicate, out = []) {
    if (!node || typeof node !== 'object') return out
    if (predicate(node)) out.push(node)
    if (node.props?.footer) findAll(node.props.footer, predicate, out)
    for (const child of node.children || []) findAll(child, predicate, out)
    return out
  }

  function textOf(node) {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (!node || typeof node !== 'object') return ''
    return (node.children || []).map(textOf).join('')
  }

  function render() {
    while (pendingUpdates.length > 0) {
      const { index, value } = pendingUpdates.shift()
      slots[index] = typeof value === 'function' ? value(slots[index]) : value
    }
    cursor = 0
    dirty = false
    view = sandbox.DraftWorkbench(props)
    // Simulate real DOM mount/unmount of the select-all checkbox so remounting resets `.indeterminate` to false.
    const refHost = findAll(view, n => n.type === 'span' && n.props.ref)[0]
    if (refHost) {
      if (!mountedSelectAll) {
        selectAllInput = { indeterminate: false }
        mountedSelectAll = true
      }
      refHost.props.ref.current = { querySelector: () => selectAllInput }
    } else {
      mountedSelectAll = false
    }
  }

  async function flush() {
    for (let round = 0; round < 12; round++) {
      const queued = effects.splice(0)
      for (const fn of queued) fn()
      await new Promise(resolve => setImmediate(resolve))
      if (dirty) render()
      if (!effects.length && !dirty) break
    }
  }

  render()
  return {
    flush,
    render,
    calls,
    get selectAllInput() { return selectAllInput },
    setProps(next) { props = { ...props, ...next }; render() },
    setServerDrafts(next) { drafts = structuredClone(next) },
    getView: () => view,
    findAll: predicate => findAll(view, predicate),
    textOf,
  }
}

const makeDraft = (n, extra = {}) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  revision: 1,
  account: 'default',
  to: `u${n}@example.test`,
  cc: '',
  subject: `Draft ${n}`,
  text: `Body ${n}`,
  attachments: [],
  state: 'draft',
  createdAt: '2026-11-26T00:00:00.000Z',
  updatedAt: '2026-11-26T00:00:00.000Z',
  ...extra,
})

async function openDraft(ui, draft) {
  await ui.flush()
  ui.setProps({ composeRequest: { id: 'open-' + draft.id, draftId: draft.id } })
  await ui.flush()
}

const composerSubject = ui => ui.findAll(n => n.type === 'Input' && n.props.id === 'draft-id-subject')[0]
const reviewButton = ui => ui.findAll(n => n.type === 'Button' && ui.textOf(n) === 'Review before sending')[0]
const attachmentInput = ui => ui.findAll(n => n.type === 'input' && n.props.type === 'file')[0]

test('reply polishing shares only the author text on confirmation and keeps the thread intact', async () => {
  const quoted = '\r\n\r\n在 周一，sender@example.test 写道：\r\n> Original text'
  const draft = makeDraft(4, { reply: { uid: 7, mode: 'reply' }, text: 'Hi' + quoted })
  const ui = mountDraftWorkbench({ initialDrafts: [draft], onAction: name => name === 'polishReply' ? {text:'Hello!'} : undefined })
  const click = async label => {
    const button = ui.findAll(n => n.type === 'Button' && ui.textOf(n) === label)[0]
    assert.ok(button && !button.props.disabled, label)
    await button.props.onClick()
    await ui.flush()
  }
  await openDraft(ui, draft)
  await click('Polish reply with AI')
  assert.equal(ui.calls.some(c=>c.action==='polishReply'),false)
  await click('Start polishing')
  const payload=ui.calls.find(c=>c.action==='polishReply').payload
  assert.deepEqual({...payload},{id:draft.id,revision:1,text:'Hi',confirmed:true})
  await click('Keep original')
  await click('Polish reply with AI')
  await click('Start polishing')
  await click('Use suggestion')
  assert.equal(ui.calls.some(c=>['update','send','preview','schedule'].includes(c.action)),false)
  await click('Save draft')
  const saved=ui.calls.find(c=>c.action==='update').payload
  assert.equal(saved.text,'Hello!'+quoted)
  assert.equal(saved.to,draft.to)
})

test('DraftWorkbench saves current edits before review and still requires the final send confirmation', async () => {
  const draft = makeDraft(1)
  const ui = mountDraftWorkbench({ initialDrafts: [draft] })
  await openDraft(ui, draft)
  composerSubject(ui).props.onChange({ target: { value: 'Edited just before review' } })
  await ui.flush()

  assert.equal(reviewButton(ui).props.disabled, false, 'unsaved edits do not block review')
  await reviewButton(ui).props.onClick()
  await ui.flush()

  const actions = ui.calls.filter(call => ['update', 'preview', 'send', 'schedule'].includes(call.action))
  assert.deepEqual(actions.map(call => call.action), ['update', 'preview'])
  assert.equal(actions[0].payload.subject, 'Edited just before review')
  assert.equal(actions[0].payload.revision, 1)
  assert.equal(actions[1].payload.revision, 2, 'preview uses the returned saved revision, not stale React state')
  const review = ui.findAll(n => typeof n.type === 'function' && n.type.name === 'DraftSendReview')[0]
  assert.equal(review.props.preview.draft.subject, 'Edited just before review')
  assert.equal(review.props.acknowledged, false)
  const confirm = ui.findAll(n => n.type === 'Button' && ui.textOf(n) === 'Confirm send')[0]
  assert.equal(confirm.props.disabled, true, 'the separate explicit review acknowledgement remains required')
  assert.equal(ui.findAll(n => n.type === 'small' && ui.textOf(n) === 'Unsaved').length, 0)
})

test('DraftWorkbench saves edits and attachment removals once before uploading sequential file revisions', async () => {
  const draft = makeDraft(2, { attachments: [{ id: 'old-file', filename: 'old.txt', size: 4 }] })
  const ui = mountDraftWorkbench({ initialDrafts: [draft] })
  await openDraft(ui, draft)
  composerSubject(ui).props.onChange({ target: { value: 'Edited with files' } })
  ui.findAll(n => n.type === 'Button' && n.props['aria-label'] === 'Remove attachment old.txt')[0].props.onClick()
  await ui.flush()

  const input = attachmentInput(ui)
  assert.equal(input.props.disabled, false, 'unsaved edits do not block the file chooser')
  const files = [{ name: 'first.txt', size: 5 }, { name: 'second.txt', size: 6 }]
  const target = { files, value: 'selected files' }
  await input.props.onChange({ target })
  await ui.flush()

  const actions = ui.calls.filter(call => ['update', 'get', 'upload'].includes(call.action))
  assert.deepEqual(actions.map(call => call.action), ['get', 'update', 'get', 'upload', 'upload'])
  const update = actions.find(call => call.action === 'update')
  assert.equal(update.payload.subject, 'Edited with files')
  assert.equal(update.payload.attachments.length, 0, 'queued removals persist before attachment-size preflight')
  const uploads = actions.filter(call => call.action === 'upload')
  assert.deepEqual(uploads.map(call => call.payload.revision), [2, 3])
  assert.equal(uploads[0].upload, files[0], 'upload the selected File itself')
  assert.equal(uploads[1].upload, files[1])
  assert.equal(target.value, '', 'file input can select the same file again after the action')
  assert.equal(composerSubject(ui).props.value, 'Edited with files')
  assert.equal(ui.findAll(n => n.type === 'Button' && n.props['aria-label']?.startsWith('Remove attachment ')).length, 2)
  assert.equal(ui.findAll(n => n.type === 'Button' && n.props['aria-label'] === 'Remove attachment old.txt').length, 0)
  assert.equal(ui.calls.filter(call => ['send', 'schedule', 'preview'].includes(call.action)).length, 0)
})

test('DraftWorkbench preserves unsaved edits and stops review or upload if its automatic save conflicts', async () => {
  for (const action of ['review', 'upload']) {
    const draft = makeDraft(3)
    const ui = mountDraftWorkbench({
      initialDrafts: [draft],
      onAction(name) { if (name === 'update') throw new Error('changed in another window') },
    })
    await openDraft(ui, draft)
    composerSubject(ui).props.onChange({ target: { value: 'Keep my unsaved subject' } })
    await ui.flush()
    if (action === 'review') await reviewButton(ui).props.onClick()
    else await attachmentInput(ui).props.onChange({ target: { files: [{ name: 'pending.txt', size: 7 }], value: '' } })
    await ui.flush()

    assert.equal(composerSubject(ui).props.value, 'Keep my unsaved subject')
    assert.ok(ui.findAll(n => n.type === 'Status' && n.props.tone === 'error').some(n => ui.textOf(n).includes('changed in another window')))
    assert.equal(ui.calls.filter(call => ['preview', 'upload', 'send', 'schedule'].includes(call.action)).length, 0)
    assert.equal(ui.findAll(n => n.type === 'Button' && ui.textOf(n) === 'Save draft')[0].props.disabled, false)
  }
})

test('DraftWorkbench retains confirmed uploads and their revision when a later file fails and list refresh also fails', async () => {
  const draft = makeDraft(4)
  let failList = false
  let failSecond = true
  const ui = mountDraftWorkbench({
    initialDrafts: [draft],
    onAction(action, _payload, upload) {
      if (action === 'upload' && upload.name === 'second.txt' && failSecond) {
        failList = true
        throw new Error('second upload failed')
      }
    },
    onList(drafts) {
      if (failList) throw new Error('list refresh also failed')
      return { drafts: structuredClone(drafts), accounts: ['default'] }
    },
  })
  await openDraft(ui, draft)
  composerSubject(ui).props.onChange({ target: { value: 'Save before the partial upload' } })
  await ui.flush()
  await attachmentInput(ui).props.onChange({ target: {
    files: [{ name: 'first.txt', size: 5 }, { name: 'second.txt', size: 6 }], value: '',
  } })
  await ui.flush()

  assert.equal(composerSubject(ui).props.value, 'Save before the partial upload')
  assert.ok(ui.findAll(n => n.type === 'Button' && n.props['aria-label'] === 'Remove attachment first.txt')[0])
  assert.equal(ui.findAll(n => n.type === 'Button' && n.props['aria-label'] === 'Remove attachment second.txt').length, 0)
  assert.ok(ui.findAll(n => n.type === 'Status' && n.props.tone === 'error').some(n => ui.textOf(n).includes('second upload failed')))
  assert.ok(ui.findAll(n => n.type === 'Status' && n.props.tone === 'success').some(n => ui.textOf(n).includes('Added 1 attachment(s); upload did not finish')))
  assert.equal(ui.calls.filter(call => call.action === 'upload').length, 2, 'no automatic retry on failure')

  failList = false
  failSecond = false
  await attachmentInput(ui).props.onChange({ target: { files: [{ name: 'second.txt', size: 6 }], value: '' } })
  await ui.flush()
  const uploads = ui.calls.filter(call => call.action === 'upload')
  assert.deepEqual(uploads.map(call => call.payload.revision), [2, 3, 3], 'retry uses the revision returned by the confirmed first upload')
  assert.equal(ui.calls.filter(call => call.action === 'update').length, 1, 'retry does not redundantly save unchanged edits')
  assert.equal(ui.findAll(n => n.type === 'Button' && n.props['aria-label']?.startsWith('Remove attachment ')).length, 2)
  assert.equal(ui.calls.filter(call => ['preview', 'send', 'schedule'].includes(call.action)).length, 0)
})

test('DraftWorkbench rebases the editor when an upload commits but its response is lost', async () => {
  const draft = makeDraft(8)
  let loseResponse = true
  const ui = mountDraftWorkbench({
    initialDrafts: [draft],
    onAction(action, _payload, upload, serverDrafts) {
      if (action === 'upload' && upload.name === 'first.txt' && loseResponse) {
        loseResponse = false
        const serverDraft = serverDrafts.find(value => value.id === draft.id)
        serverDraft.attachments.push({ id: 'committed-first', filename: upload.name, size: upload.size })
        serverDraft.revision++
        throw new Error('upload response lost after server commit')
      }
    },
  })
  await openDraft(ui, draft)
  composerSubject(ui).props.onChange({ target: { value: 'Saved before ambiguous upload' } })
  await ui.flush()
  await attachmentInput(ui).props.onChange({ target: {
    files: [{ name: 'first.txt', size: 5 }], value: '',
  } })
  await ui.flush()

  assert.equal(composerSubject(ui).props.value, 'Saved before ambiguous upload')
  assert.ok(ui.findAll(n => n.type === 'Button' && n.props['aria-label'] === 'Remove attachment first.txt')[0])
  assert.ok(ui.findAll(n => n.type === 'Status' && n.props.tone === 'error').some(n => ui.textOf(n).includes('upload response lost after server commit')))
  assert.equal(ui.calls.filter(call => call.action === 'upload').length, 1, 'ambiguous uploads are never retried automatically')

  await attachmentInput(ui).props.onChange({ target: { files: [{ name: 'second.txt', size: 6 }], value: '' } })
  await ui.flush()
  const uploads = ui.calls.filter(call => call.action === 'upload')
  assert.deepEqual(uploads.map(call => call.payload.revision), [2, 3], 'a deliberate retry uses the server revision refreshed after the lost response')
  assert.equal(ui.findAll(n => n.type === 'Button' && n.props['aria-label']?.startsWith('Remove attachment ')).length, 2)
  assert.equal(composerSubject(ui).props.value, 'Saved before ambiguous upload')
})

test('DraftWorkbench supports indeterminate select-all, Shift+Click range selection, sending guard and full batch deletion', async () => {
  const initialDrafts = [
    makeDraft(1),
    makeDraft(2, { state: 'scheduled', sendAt: '2026-11-27T00:00:00.000Z' }),
    makeDraft(3, { state: 'sending' }),
    makeDraft(4),
    makeDraft(5),
    makeDraft(6),
    makeDraft(7),
  ]
  const ui = mountDraftWorkbench({ initialDrafts })
  await ui.flush()

  // Sending draft checkbox must be disabled; delete button disabled when nothing checked.
  const checkboxes = ui.findAll(n => n.type === 'Checkbox')
  assert.equal(checkboxes.length, 8, '1 select-all + 7 draft checkboxes')
  assert.equal(checkboxes[0].props.checked, false)
  assert.equal(checkboxes[3].props.disabled, true, 'sending draft #3 must not be selectable')
  assert.equal(ui.selectAllInput.indeterminate, false)

  // Check draft #1 -> select-all enters indeterminate state.
  checkboxes[1].props.onChange(true)
  await ui.flush()
  assert.equal(ui.selectAllInput.indeterminate, true)

  // Shift+Click draft #6 -> selects #1, #2, #4, #5, #6 while skipping sending draft #3.
  const rowSpans = ui.findAll(n => n.type === 'span' && typeof n.props.onClickCapture === 'function')
  rowSpans[5].props.onClickCapture({ shiftKey: true })
  ui.findAll(n => n.type === 'Checkbox')[6].props.onChange(true)
  await ui.flush()
  const checkedRows = ui.findAll(n => n.type === 'div' && n.props['data-checked'] === 'true')
  assert.equal(checkedRows.length, 5)

  // Select all selects all 6 deletable drafts and clears indeterminate.
  ui.findAll(n => n.type === 'Checkbox')[0].props.onChange(true)
  await ui.flush()
  assert.equal(ui.selectAllInput.indeterminate, false)
  assert.equal(ui.findAll(n => n.type === 'Checkbox')[0].props.checked, true)

  // Open batch delete confirmation dialog.
  const deleteBtn = ui.findAll(n => n.type === 'Button' && ui.textOf(n).includes('Delete selected (6)'))[0]
  assert.ok(deleteBtn)
  deleteBtn.props.onClick()
  await ui.flush()

  const dialog = ui.findAll(n => n.type === 'Dialog' && n.props.title === 'Delete selected local drafts')[0]
  assert.ok(dialog)
  const dialogText = ui.textOf(dialog)
  assert.match(dialogText, /Includes scheduled drafts/)
  assert.match(dialogText, /And 1 more draft(?!s)/, 'preview caps at 5 items and uses singular grammar for 1 hidden draft')

  // Confirm deletion -> sends deleteMany with all 6 deletable items and updates list + success notice.
  const confirmBtn = ui.findAll(n => n.type === 'Button' && ui.textOf(n).includes('Confirm delete (6)'))[0]
  assert.ok(confirmBtn)
  await confirmBtn.props.onClick()
  await ui.flush()

  const batchCall = ui.calls.find(c => c.action === 'deleteMany')
  assert.ok(batchCall)
  assert.equal(batchCall.payload.confirmed, true)
  assert.equal(batchCall.payload.items.length, 6)
  assert.ok(!batchCall.payload.items.some(i => i.id === initialDrafts[2].id), 'sending draft excluded')

  const status = ui.findAll(n => n.type === 'Status' && n.props.tone === 'success')[0]
  assert.ok(status)
  assert.match(ui.textOf(status), /Deleted 6 local drafts/)
  assert.equal(ui.findAll(n => n.type === 'div' && n.props['data-dsh-row'] !== undefined).length, 1, 'only sending draft remains')
})

test('DraftWorkbench warns on unsaved edits, handles partial skip and keeps dialog open on error', async () => {
  const d1 = makeDraft(1)
  const d2 = makeDraft(2)
  let failOnce = true
  const ui = mountDraftWorkbench({
    initialDrafts: [d1, d2],
    cached: {
      selected: d1,
      form: { account: 'default', to: d1.to, cc: '', subject: 'Unsaved subject change', text: d1.text, html: '', sendAt: '', attachments: [] },
    },
    async onDeleteMany(payload, setDrafts, current) {
      if (failOnce) { failOnce = false; throw new Error('disk temporarily busy') }
      // Simulate d1 deleted, d2 skipped due to conflict.
      setDrafts(current.filter(d => d.id !== d1.id))
      return { removed: [d1.id], skipped: [{ id: d2.id, reason: 'conflict' }] }
    },
  })
  await ui.flush()

  // Select both and open dialog -> unsaved edits warning must appear.
  ui.findAll(n => n.type === 'Checkbox')[0].props.onChange(true)
  await ui.flush()
  ui.findAll(n => n.type === 'Button' && ui.textOf(n).includes('Delete selected (2)'))[0].props.onClick()
  await ui.flush()

  let dialog = ui.findAll(n => n.type === 'Dialog' && n.props.title === 'Delete selected local drafts')[0]
  assert.match(ui.textOf(dialog), /unsaved edits/)

  // First attempt fails -> dialog stays open with error banner and selection preserved.
  await ui.findAll(n => n.type === 'Button' && ui.textOf(n).includes('Confirm delete (2)'))[0].props.onClick()
  await ui.flush()
  dialog = ui.findAll(n => n.type === 'Dialog' && n.props.title === 'Delete selected local drafts')[0]
  assert.ok(dialog, 'dialog stays open on request failure')
  assert.match(ui.textOf(dialog), /disk temporarily busy/)

  // Retry succeeds partially -> dialog closes, warning banner explains partial skip, deleted dirty draft is cleared.
  await ui.findAll(n => n.type === 'Button' && ui.textOf(n).includes('Confirm delete (2)'))[0].props.onClick()
  await ui.flush()
  assert.equal(ui.findAll(n => n.type === 'Dialog' && n.props.title === 'Delete selected local drafts').length, 0)
  const warn = ui.findAll(n => n.type === 'Status' && n.props.tone === 'warn')[0]
  assert.ok(warn)
  assert.match(ui.textOf(warn), /Deleted 1 local draft; 1 skipped/)
  // Deleted dirty draft #1 was cleared, so remaining draft #2 is not marked Unsaved.
  assert.doesNotMatch(ui.textOf(ui.getView()), /Unsaved/)
})

test('DraftWorkbench restores indeterminate after tab switch, clears stale shift/modal state, handles compose collision and removes deleted drafts even if reload fails', async () => {
  const initialDrafts = [
    makeDraft(1),
    makeDraft(2, { state: 'sending' }),
    makeDraft(3),
    makeDraft(4),
  ]
  let failReload = false
  const ui = mountDraftWorkbench({
    initialDrafts,
    async onList(current) {
      if (failReload) throw new Error('transient list refresh error')
      return { drafts: structuredClone(current), accounts: ['default'], attachmentLimits: {}, attachmentLimit: 20 * 1024 * 1024 }
    },
  })
  await ui.flush()

  // 1. Check draft #1 -> indeterminate is true; switch away and back -> fresh DOM input restores indeterminate === true.
  ui.findAll(n => n.type === 'Checkbox')[1].props.onChange(true)
  await ui.flush()
  assert.equal(ui.selectAllInput.indeterminate, true)

  ui.setProps({ active: false })
  await ui.flush()
  ui.setProps({ active: true })
  await ui.flush()
  assert.equal(ui.selectAllInput.indeterminate, true, 'indeterminate must be restored on remount after tab switch')

  // 2. Shift+pointerdown on disabled sending row #2 must NOT leak shift state into a subsequent Spacebar toggle on row #4.
  const rowSpans = ui.findAll(n => n.type === 'span' && typeof n.props.onPointerDownCapture === 'function')
  rowSpans[1].props.onPointerDownCapture({ shiftKey: true })
  rowSpans[3].props.onKeyDownCapture({ key: ' ', shiftKey: false })
  ui.findAll(n => n.type === 'Checkbox')[4].props.onChange(true)
  await ui.flush()
  const checkedAfterSpace = ui.findAll(n => n.type === 'div' && n.props['data-checked'] === 'true')
  assert.equal(checkedAfterSpace.length, 2, 'only #1 and #4 should be checked, not range #1..#4')

  // Clear selection, check only #1, open batch delete dialog (verify singular confirmation copy).
  ui.findAll(n => n.type === 'Button' && ui.textOf(n) === 'Clear selection')[0].props.onClick()
  await ui.flush()
  ui.findAll(n => n.type === 'Checkbox')[1].props.onChange(true)
  await ui.flush()
  ui.findAll(n => n.type === 'Button' && ui.textOf(n).includes('Delete selected (1)'))[0].props.onClick()
  await ui.flush()
  let batchDialog = ui.findAll(n => n.type === 'Dialog' && n.props.title === 'Delete selected local drafts')[0]
  assert.ok(batchDialog)
  assert.match(ui.textOf(batchDialog), /Deletes 1 selected local draft and its plugin-uploaded copies/)

  // 3. If #1 transitions to sending on refresh while dialog is open, batchDeleteOpen resets so checking #3 later does not pop up the dialog.
  ui.setServerDrafts([makeDraft(1, { state: 'sending' }), makeDraft(2, { state: 'sending' }), makeDraft(3), makeDraft(4)])
  ui.findAll(n => n.type === 'Button' && ui.textOf(n) === 'Refresh list')[0].props.onClick()
  await ui.flush()
  assert.equal(ui.findAll(n => n.type === 'Dialog' && n.props.title === 'Delete selected local drafts').length, 0)
  ui.findAll(n => n.type === 'Checkbox')[3].props.onChange(true)
  await ui.flush()
  assert.equal(ui.findAll(n => n.type === 'Dialog' && n.props.title === 'Delete selected local drafts').length, 0, 'checking another draft must not re-open stale batch dialog')

  // 4. Open batch delete dialog, then trigger composeRequest -> batch dialog closes so two dialogs never stack.
  ui.findAll(n => n.type === 'Button' && ui.textOf(n).includes('Delete selected (1)'))[0].props.onClick()
  await ui.flush()
  assert.equal(ui.findAll(n => n.type === 'Dialog' && n.props.title === 'Delete selected local drafts').length, 1)
  ui.setProps({ composeRequest: { id: 'compose-1', account: 'default' } })
  await ui.flush()
  assert.equal(ui.findAll(n => n.type === 'Dialog' && n.props.title === 'Delete selected local drafts').length, 0)
  assert.equal(ui.findAll(n => n.type === 'Dialog' && n.props.title === 'Compose').length, 1)
  // Close composer cleanly.
  ui.findAll(n => n.type === 'Dialog' && n.props.title === 'Compose')[0].props.onClose()
  await ui.flush()

  // 5. If deleteMany succeeds and subsequent reload() fails, deleted drafts are still immediately removed from the rendered list.
  ui.findAll(n => n.type === 'Button' && ui.textOf(n).includes('Delete selected (1)'))[0].props.onClick()
  await ui.flush()
  failReload = true
  await ui.findAll(n => n.type === 'Button' && ui.textOf(n).includes('Confirm delete (1)'))[0].props.onClick()
  await ui.flush()
  assert.equal(ui.findAll(n => n.type === 'div' && n.props['data-dsh-row'] !== undefined).length, 4, 'optimistic filter removed deleted draft #3 despite reload failure')
  assert.match(ui.textOf(ui.getView()), /transient list refresh error/)
})

test('same-subject replies stay distinguishable in the list, checkbox labels and deletion preview', async () => {
  const quote = '\n\nOn 1 December 2026, Pat wrote:\n> Original private text'
  const same = { subject: 'Re: Update', reply: { uid: 7 }, to: 'pat@example.test' }
  const ui = mountDraftWorkbench({ initialDrafts: [
    makeDraft(1, { ...same, text: quote }),
    makeDraft(2, { ...same, text: 'Send Thursday.\nThanks!' + quote }),
  ] })
  await ui.flush()
  const rows = ui.findAll(n => n.props?.['data-draft-summary'] === '')
  assert.equal(rows.length, 2)
  assert.match(ui.textOf(rows[0]), /No reply written yet/)
  assert.match(ui.textOf(rows[1]), /Send Thursday\. Thanks!/)
  assert.ok(rows.every(row => !ui.textOf(row).includes('Original private text')))
  const [, first, second] = ui.findAll(n => n.type === 'Checkbox')
  assert.notEqual(first.props.label, second.props.label)
  assert.match(second.props.label, /pat@example\.test/)
  second.props.onChange(true)
  await ui.flush()
  ui.findAll(n => n.type === 'Button' && ui.textOf(n) === 'Delete selected (1)')[0].props.onClick()
  await ui.flush()
  const dialog = ui.findAll(n => n.type === 'Dialog')[0]
  assert.match(ui.textOf(dialog), /#0002/)
  assert.match(ui.textOf(dialog), /Send Thursday/)
  assert.doesNotMatch(ui.textOf(dialog), /#0001/)
})

test('draft summaries handle translated quote headers, forwards, HTML-only content and exact copies', async () => {
  const ui = mountDraftWorkbench({ initialDrafts: [
    makeDraft(1, { reply: {}, text: '周五开会。\n\n在 今天，李 写道：\n> 机密原文' }),
    makeDraft(2, { reply: {}, text: '\nLe 1 mai, Lee a écrit :\n> Ancien texte' }),
    makeDraft(3, { reply: { mode: 'forward' }, text: '\n---------- Forwarded message ----------\nFrom: someone' }),
    makeDraft(4, { text: '', html: '<b>markup</b>', to: '', cc: 'copy@example.test' }),
    ...[5, 6].map(i => makeDraft(i, { id: String(i) + 'c0ffee', subject: '', to: '', text: 'identical', updatedAt: 'bad' })),
  ] })
  await ui.flush()
  const rows = ui.findAll(n => n.props?.['data-draft-summary'] === '').map(ui.textOf)
  assert.match(rows[0], /周五开会。/)
  assert.match(rows[1], /No reply written yet/)
  assert.match(rows[2], /No message text/)
  assert.match(rows[3], /copy@example\.test.*Formatted HTML/)
  assert.match(rows[4], /Untitled draft.*No recipient yet/)
  assert.notEqual(rows[4], rows[5])
  assert.doesNotMatch(rows.join(' '), /机密原文|Ancien texte|someone|markup|Invalid Date/)
})


test('markup-only HTML replies use localized summaries without exposing automatic quotes', async () => {
  const original = {
    from: [{ name: 'Pat', address: 'pat@example.test' }], to: [{ address: 'me@example.test' }], cc: [],
    subject: 'Update', date: '2026-12-15T10:00:00.000Z', text: 'PRIVATE ORIGINAL QUOTE',
    messageId: 'original@example.test', references: '',
  }
  const htmlDrafts = ['en', 'fr', 'zh'].flatMap(locale => ['reply', 'reply-all', 'forward'].map(mode => {
    const built = buildReplyMessage(original, mode, 'me@example.test', '', 'target@example.test', { html: '<hr>', locale, timeZone: 'UTC' })
    return { ...built, reply: { uid: 42, folder: 'INBOX', mode } }
  }))
  const quoteOnly = buildReplyMessage(original, 'reply', 'me@example.test', '', '', { locale: 'en', timeZone: 'UTC' })
  const written = buildReplyMessage(original, 'reply', 'me@example.test', '', '', { html: '<b>Thanks Pat</b>', locale: 'en', timeZone: 'UTC' })
  const drafts = [
    ...htmlDrafts.map((draft, i) => makeDraft(i + 1, draft)),
    makeDraft(20, { text: '', html: '<b>private html reply</b>', reply: { uid: 42 } }),
    makeDraft(21, { ...quoteOnly, reply: { uid: 42 } }),
    makeDraft(22, { ...written, reply: { uid: 42 } }),
  ]
  for (const language of ['en', 'zh']) {
    const ui = mountDraftWorkbench({ initialDrafts: drafts, language })
    await ui.flush()
    const rows = ui.findAll(n => n.props?.['data-draft-summary'] === '').map(ui.textOf)
    for (const row of rows.slice(0, 10)) assert.ok(row.includes(language === 'zh' ? 'HTML 排版' : 'Formatted HTML'), row)
    assert.ok(rows[10].includes(language === 'zh' ? '还没写回复' : 'No reply written yet'))
    assert.match(rows[11], /Thanks Pat/)
    assert.doesNotMatch(rows.join(' '), /PRIVATE ORIGINAL QUOTE|private html reply|本邮件为 HTML 正文|<hr>|<b>/)
    assert.equal(ui.calls.some(call => ['send', 'confirm', 'schedule'].includes(call.action)), false)
  }
})

test('matching subjects keep distinct submission labels and recipient details', async () => {
  const same = { subject: 'Weekly update', state: 'sent' }
  const ui = mountDraftWorkbench({ initialDrafts: [
    makeDraft(1, { ...same, to: 'g@example.test', receipt: { submission: { transport: 'graph' } } }),
    makeDraft(2, { ...same, to: 's@example.test' }),
  ] })
  await ui.flush()
  const rows = ui.findAll(n => n.props?.['data-draft-summary'] === '').map(row => ui.textOf(row))
  assert.equal(rows.length, 2)
  assert.match(rows[0], /#0001.*g@example\.test.*Submitted to Microsoft Graph/)
  assert.match(rows[1], /#0002.*s@example\.test.*Server receipt saved/)
  assert.doesNotMatch(rows[1], /Graph/)
  assert.equal(ui.calls.filter(call => call.action === 'send').length, 0)
})

test('Graph receipts use neutral submission status with collapsed trace details for old and new receipts', async () => {
 for(const accepted of [[],['u83@example.test']]) {
  const draft=makeDraft(83,{state:'sent',requestId:'10000000-0000-4000-8000-000000000073',receipt:{account:'default',messageId:'',accepted,rejected:[],response:'Microsoft Graph: 202 Accepted (submission only)',submission:{transport:'graph',status:202,recipients:['u83@example.test'],requestId:'20000000-0000-4000-8000-000000000074',date:'2026-12-11T13:30:58.000Z'}}})
  const ui=mountDraftWorkbench({initialDrafts:[draft]});await openDraft(ui,draft)
  const status=ui.findAll(n=>n.type==='Status' && ui.textOf(n).includes('Graph'))[0]
  assert.ok(status);assert.equal(status.props.tone,'info')
  assert.match(ui.textOf(status),/Submitted to Microsoft Graph/)
  assert.doesNotMatch(ui.textOf(status),/delivery.*unconfirmed|Server accepted:|Server rejected:/i)
  const details=ui.findAll(n=>n.type==='details' && ui.textOf(n).includes('Submission details'))[0]
  assert.ok(details,'diagnostics remain available on demand');assert.ok(!details.props.open)
  assert.match(ui.textOf(details),/20000000-0000-4000-8000-000000000074/)
  assert.match(ui.textOf(details),/10000000-0000-4000-8000-000000000073/)
  assert.match(ui.textOf(details),/202.*accepted|accepted.*202/i)
  assert.match(ui.textOf(details),/does not confirm delivery/i)
  assert.equal(ui.findAll(n=>n.type==='Status' && ['warn','error'].includes(n.props.tone) && ui.textOf(n)).length,0)
  assert.equal(ui.findAll(n=>n.type==='p' && /Request ID:/.test(ui.textOf(n))).length,0)
  assert.equal(ui.findAll(n=>n.type==='Button' && /Confirm send|Review before sending/.test(ui.textOf(n))).length,0)
  assert.equal(ui.calls.filter(c=>c.action==='send').length,0)
 }
})
test('DraftWorkbench edits Bcc and saves it before the reviewed submission', async () => {
  const draft = makeDraft(81, { bcc: '' })
  const ui = mountDraftWorkbench({ initialDrafts: [draft] })
  await openDraft(ui, draft)
  const bcc = ui.findAll(n => n.type === 'RecipientField' && n.props.label === 'Blind copy Bcc')[0]
  assert.ok(bcc, 'Bcc uses the existing recipient editor')
  bcc.props.onChange('hidden@example.test')
  await ui.flush()
  await reviewButton(ui).props.onClick()
  await ui.flush()
  assert.equal(ui.calls.find(c => c.action === 'update').payload.bcc, 'hidden@example.test')
  const review = ui.findAll(n => typeof n.type === 'function' && n.type.name === 'DraftSendReview')[0]
  assert.equal(review.props.preview.draft.bcc, 'hidden@example.test')
})

test('DraftWorkbench forwards the exact reviewed nonce on explicit send confirmation', async () => {
  const draft = makeDraft(82)
  const ui = mountDraftWorkbench({ initialDrafts: [draft], onAction(action, payload) {
    if (action === 'preview') return { id: 'review-proof', nonce: 'one-use-fixture-nonce', draft, from: { address: 'sender@example.test' }, matching: { blocked: false, rows: [] }, attachments: [] }
    if (action === 'send') return { draft: { ...draft, state: 'sent' } }
  } })
  await openDraft(ui, draft)
  await reviewButton(ui).props.onClick()
  await ui.flush()
  const review = ui.findAll(n => typeof n.type === 'function' && n.type.name === 'DraftSendReview')[0]
  review.props.onAcknowledge(true)
  await ui.flush()
  await ui.findAll(n => n.type === 'Button' && ui.textOf(n) === 'Confirm send')[0].props.onClick()
  await ui.flush()
  assert.equal(ui.calls.find(c => c.action === 'send').payload.nonce, 'one-use-fixture-nonce')
})

test('the draft list shows the live capacity and prevents copying over the limit without blocking edits', async () => {
  const first = makeDraft(1)
  const ui = mountDraftWorkbench({
    initialDrafts: [first, makeDraft(2)],
    onList: drafts => ({ drafts: structuredClone(drafts), accounts: ['default'], maxDrafts: 1 }),
  })
  await ui.flush()
  assert.equal(ui.findAll(n => n.type === 'h2' && ui.textOf(n) === 'Local drafts · 2 / 1').length, 1)
  await openDraft(ui, first)
  assert.equal(ui.findAll(n => n.type === 'Button' && ui.textOf(n) === 'Copy to a new draft')[0].props.disabled, true)
  assert.ok(!composerSubject(ui).props.disabled)
})
