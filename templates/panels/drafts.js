const DRAFT_ROUTE = "api/dsh-email/drafts";
const draftAttachmentSize = bytes => bytes >= 1024 * 1024 ? (bytes / 1024 / 1024) + " MiB" : (bytes / 1024) + " KiB";
// Retain edits for the current browser session when the host closes settings.
let draftUiCache = null;
async function draftApi(action, payload, upload, signal) {
  const init = { credentials: "same-origin", method: "POST", headers: { "x-dsh-email-draft": "1", "Content-Type": upload ? "application/octet-stream" : "application/json" }, signal };
  if (upload) {
    Object.assign(init.headers, { "x-dsh-draft-id": payload.id, "x-dsh-draft-revision": String(payload.revision), "x-dsh-draft-filename": encodeURIComponent(upload.name) });
    init.body = upload;
  } else {
    init.body = JSON.stringify({ ...payload, action });
  }
  const response = await fetch(upload ? DRAFT_ROUTE + "/upload" : DRAFT_ROUTE, init);
  const result = await response.json();
  if (!response.ok || !result.ok) {
    const error = new Error(result.error && result.error.message || dt("邮件操作失败", "Email action failed"));
    error.code = result.error && result.error.code;
    error.status = response.status;
    error.message = emailError(error);
    throw error;
  }
  return result.value;
}

const draftForm = draft => ({
  account: draft.account || "", to: draft.to || "", cc: draft.cc || "", bcc: draft.bcc || "", subject: draft.subject || "",
  text: draft.text || "", html: draft.html || "", sendAt: draft.sendAt || "", attachments: draft.attachments.map(file => file.id),
});
const draftState = (state, receipt) => state === 'sent' && receipt?.submission?.transport === 'graph' ? dt('已提交至 Microsoft Graph', 'Submitted to Microsoft Graph') : ({
  draft: dt("未发送", "Not sent"),
  scheduled: dt('等待定时发送','Scheduled'),
  sending: dt("正在提交 / 待核对", "Submitting / check mailbox"),
  sent: dt("已保存服务端回执", "Server receipt saved"),
  uncertain: dt("结果未确定，请核对邮箱", "Outcome uncertain, check mailbox"),
})[state] || state;
// The composer adds a localized attribution and quoted message to replies.
// Only summarize the author's plain text. Never mount an HTML draft in a list.
function replyParts(text) {
  // Preserve the exact line endings, attribution, and original message.
  const boundary = /^[ \t]*(?:>|On .* wrote:|在 .* 写道：|Le .* a écrit :|-{3,}\s*(?:Original Message|Forwarded message|原始邮件|转发的邮件|Message transféré))/im.exec(text);
  const before = text.slice(0, boundary ? boundary.index : text.length).trimEnd();
  return { author: before.trimStart(), suffix: text.slice(before.length) };
}

function draftExcerpt(draft) {
  let text = draft.text || '';
  if (draft.reply) {
    const lines = text.split(/\r?\n/);
    const quote = lines.findIndex((line, i) =>
      /^---------- (?:Forwarded message|转发的邮件|Message transféré) ----------$/.test(line) ||
      (/^(?:On .* wrote:|在 .* 写道：|Le .* a écrit :)$/.test(line) && /^>/.test(lines[i + 1] || '')));
    if (quote >= 0) text = lines.slice(0, quote).join('\n');
  }
  const excerpt = text.trim().replace(/\s+/g, ' ');
  if (draft.html && (!excerpt || excerpt === '（本邮件为 HTML 正文，请用支持 HTML 的客户端查看）')) return dt('HTML 排版', 'Formatted HTML');
  if (excerpt) return excerpt.length <= 128 ? excerpt : Array.from(excerpt.slice(0, 260)).slice(0, 128).join('') + '…';
  return draft.reply && draft.reply.mode !== 'forward'
    ? dt('还没写回复', 'No reply written yet') : dt('暂无正文', 'No message text');
}

function draftSummaries(drafts) {
  const names = new Map();
  const result = new Map();
  for (const draft of drafts) {
    const title = (draft.subject || '').trim() || dt('未命名草稿', 'Untitled draft');
    const recipient = (draft.to || '').trim() || (draft.cc || '').trim() || dt('尚未填写收件人', 'No recipient yet');
    const when = draft.updatedAt || draft.createdAt;
    result.set(draft.id, { title, recipient, excerpt: draftExcerpt(draft),
      date: Number.isFinite(Date.parse(when)) ? formatDate(when) : '', tag: '' });
    if (!names.has(title)) names.set(title, []);
    names.get(title).push(draft.id);
  }
  // A copy may have identical text, recipient and timestamp. Keep its short
  // identifier independent of the order of the rows, even on refresh.
  for (const ids of names.values()) {
    if (ids.length < 2) continue;
    let size = 4;
    while (size < 36 && new Set(ids.map(id => id.slice(-size))).size !== ids.length) size += 2;
    for (const id of ids) result.get(id).tag = '#' + id.slice(-size).toUpperCase();
  }
  return result;
}

function renderDraftSummary(draft, summary, dirty) {
  const { title, recipient, excerpt, date, tag } = summary;
  return h('span', { className: draftCss.summary, 'data-draft-summary': '' },
    h('span', { className: draftCss.subjectLine },
      h('strong', null, title),
      tag && h('small', { className: draftCss.shortId }, tag)),
    h('small', { className: draftCss.recipient, title: recipient }, dt('收件人', 'To') + ' · ' + recipient),
    h('span', { className: draftCss.excerpt }, excerpt),
    h('span', { className: clsx(draftCss.hint, draftCss.details) },
      h('span', null, draft.account || dt('尚未选择账号', 'No account selected')),
      date && h('time', { dateTime: draft.updatedAt || draft.createdAt }, dt('修改于', 'Edited') + ' ' + date),
      h('small', { className: draftCss.draftState }, dirty ? dt('未保存', 'Unsaved') : draftState(draft.state, draft.receipt))));
}

const emptyRecipientPolicy = { skipApproval: false, addresses: [], domains: [], denyAddresses: [], denyDomains: [] };

function useDraftRecipientCheck(open, account, to, cc, bcc) {
  const [rules, setRules] = useState(null);
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!open) { setRules(null); setResult(null); return; }
    const ctrl = new AbortController();
    draftApi('rules', {}, undefined, ctrl.signal).then(value => {
      if (!ctrl.signal.aborted) setRules(value);
    }).catch(() => {
      // The saved-draft review still performs the authoritative policy check.
    });
    return () => ctrl.abort();
  }, [open]);

  const checkKey = open && account && to.trim() && rules?.accounts.includes(account) ? JSON.stringify([account, to, cc, bcc, rules.revision]) : null;
  useEffect(() => {
    if (!checkKey) return;
    const ctrl = new AbortController();
    const policy = Object.hasOwn(rules.policies, account) ? rules.policies[account] : emptyRecipientPolicy;
    const timer = setTimeout(() => {
      draftApi('matchRules', { account, to, cc, bcc, policy }, undefined, ctrl.signal)
        .then(matching => { if (!ctrl.signal.aborted) setResult({ key: checkKey, matching }); })
        .catch(error => { if (!ctrl.signal.aborted) setResult({ key: checkKey, error: emailError(error) }); });
    }, 300);
    return () => { clearTimeout(timer); ctrl.abort(); };
  }, [checkKey, rules]);

  return result?.key === checkKey ? result : null;
}

function DraftSafeBody({ rich, text }) {
  return h('div', { className: draftCss.previewBody }, rich?.nodes?.length
    ? h('div', { className: mailCss.rich }, renderMailNodes(rich.nodes, {
      styled: true, image: ({ image }, key) => rich.images[image]?.alt ? h('span', { key }, rich.images[image].alt) : null,
    }))
    : h('pre', null, text || dt('（空正文）', '(Empty body)')));
}

function DraftBodyEditor({ id, mode, setMode, form, locked, busy, onChange }) {
  const control = id + '-body';
  const rich = React.useMemo(() => mode === 'preview' ? emailUi.richEmailBody(form.html, [], true) : null, [mode, form.html]);
  const modes = [
    { value: 'text', label: dt('纯文本','Plain text') },
    { value: 'html', label: dt('HTML 排版','Formatted HTML') },
    { value: 'preview', label: dt('安全预览','Safe preview') },
  ];
  function textarea(key, label, rows) {
    const fieldId = control + '-' + mode + '-' + key;
    return h('div', { className: draftCss.field },
      h('label', { htmlFor: fieldId }, label),
      h('textarea', { id: fieldId, className: key === 'html' ? draftCss.source : undefined,
        value: form[key], rows, disabled: busy || locked, maxLength: 102400, onChange: event => onChange(key, event.target.value) }));
  }
  return h(React.Fragment, null,
    h(W.primitives().SegmentedControl, { id: control, className: draftCss.modes, value: mode, options: modes, onChange: setMode, label: dt('正文格式','Body format'), disabled: busy }),
    h('div', { className: draftCss.modePanel, role: 'tabpanel', id: control + '-' + mode + '-panel', 'aria-labelledby': control + '-' + mode },
      mode === 'preview' ? h(React.Fragment, null, h(DraftSafeBody, { rich, text: form.text }),
        rich?.limited ? h(W.Status, null, dt('正文或图文结构超过显示上限，部分内容已省略。可切换纯文本或用邮箱客户端查看。', 'Body or formatting exceeds the display limit. Some content was omitted; try plain text or your mail client.')) : null)
        : mode === 'html' ? h(React.Fragment, null,
          textarea('html', dt('HTML 正文','HTML body'), 6),
          textarea('text', dt('纯文本备选（可选）','Plain-text alternative (optional)'), 2),
          h('p', { className: draftCss.hint }, dt('预览并发送安全排版；未填写纯文本时自动生成。脚本和外部图片会移除。','Preview and send safe formatting. Plain text is generated when omitted. Scripts and external images are removed.')))
          : textarea('text', dt('正文','Message'), 6)));
}

function DraftSendReview({ preview, busy, acknowledged, onAcknowledge }) {
  const from = preview.from.name ? preview.from.name + " <" + preview.from.address + ">" : preview.from.address;
  return h('div', { className: draftCss.review },
    h('dl', { className: draftCss.reviewFacts, 'data-dsh-card': '' },
      h('div', null, h('dt', null, dt('发件账号', 'Sending account')), h('dd', null, from)),
      h('div', null, h('dt', null, dt('主题', 'Subject')), h('dd', null, preview.draft.subject)),
      preview.draft.sendAt ? h('div', null, h('dt', null, dt('定时发送时间', 'Scheduled send time')), h('dd', null, formatDate(preview.draft.sendAt))) : null),
    preview.matching.blocked ? h(W.Status, { tone: 'error' }, dt('有收件人命中禁止规则，无法发送。请修改草稿或收件人规则。', 'A recipient is blocked. Change the draft or recipient rules before sending.')) : null,
    h('ul', { className: draftCss.recipients }, preview.matching.rows.map((row, index) => h('li', { key: index, 'data-blocked': row.blocked },
      (row.field === 'bcc' ? 'Bcc: ' : row.field === 'cc' ? 'Cc: ' : 'To: ') + contactLabelOf(row.address) + ' · ' + (row.blocked ? dt('禁止发送：', 'Blocked: ') + row.value : row.matched ? dt('匹配可信规则', 'Matches a trusted rule') : dt('需要确认', 'Needs confirmation'))))),
    h(DraftSafeBody, { rich: preview.body?.rich, text: preview.body?.text || preview.draft.text }),
    preview.body?.rich?.nodes?.length ? h('details', { className: draftCss.plainAlternative },
      h('summary', null, dt('查看纯文本备选','View plain-text alternative')), h('pre', null, preview.body.text)) : null,
    preview.attachments.length ? h('ul', { className: draftCss.fileList }, preview.attachments.map(file => h('li', { key: file.id, className: draftCss.fileRow },
      h('span', null, file.filename + ' · ' + Math.ceil(file.size / 1024) + ' KiB'),
      h('a', { href: DRAFT_ROUTE + '?preview=' + encodeURIComponent(preview.id) + '&attachment=' + encodeURIComponent(file.id), download: file.filename }, dt('下载检查', 'Download to check')))))
      : h('p', { className: draftCss.hint }, dt('没有附件', 'No attachments')),
    h('p', { className: draftCss.hint }, dt('附件已固定为本次预览快照。10 分钟后需重新预览；修改草稿、账号或规则也会使预览失效。', 'Attachments are fixed to this preview. Review again after 10 minutes or when the draft, account or rules change.')),
    h(W.Checkbox, { label: dt('我已核对发件人、所有收件人、正文和附件', 'I checked the sender, all recipients, content and attachments'), checked: acknowledged, disabled: busy, onChange: onAcknowledge, modalAutofocus: true }));
}

function ScheduleDraftField({ value, disabled, onChange }) {
  const [show, setShow] = useState(!!value);
  const enabled = show || !!value;
  const date = value ? new Date(value) : null;
  const local = date && Number.isFinite(date.getTime()) ? new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
  const label = dt('定时发送（可选，当前设备时区）','Schedule (optional, this device’s timezone)');
  return h('div', { className: draftCss.schedule },
    h('div', { className: draftCss.scheduleToggle },
      h('span', { className: draftCss.fieldLabel }, label),
      h(W.primitives().Switch, { label, checked: enabled, disabled, onChange: next => { setShow(next); if (!next) onChange(''); } })),
    enabled ? h(React.Fragment, null,
      h('label', { className: draftCss.field }, h('span', { className: draftCss.fieldLabel }, dt('定时发送时间','Scheduled send time')),
        h('input', { type: 'datetime-local', value: local, disabled, onInput: event => {
          const value = event.target.value;
          onChange(value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : '');
        } })),
      h('p', { className: draftCss.hint }, dt('需保持 DSH 运行。关闭期间错过的时间不会自动补发；提交结果不确定时也不会自动重试。','Keep DSH running. Missed times while closed are not sent on restart; uncertain submissions are never retried automatically.'))) : null);
}

function DraftWorkbench({ active, defaultAccount, composeRequest, onComposeFinished }) {
  const id = React.useId();
  // Recipient autocomplete and the review list read the shared address book.
  useContactBook(active);
  const [data, setData] = useState({ drafts: [], accounts: [] });
  const [selected, setSelected] = useState(() => draftUiCache?.selected || null);
  const [form, setForm] = useState(() => draftUiCache?.form || null);
  const [mode, setMode] = useState(() => draftUiCache?.form?.html ? 'html' : 'text');
  const [editorOpen, setEditorOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState(null);
  const [polish, setPolish] = useState(null);
  const polishRequest = useRef(null);
  const closePolish = () => {
    polishRequest.current?.abort();
    polishRequest.current = null;
    setPolish(null);
  };
  useEffect(() => {
    if (!active || !editorOpen) closePolish();
    return () => { polishRequest.current?.abort(); polishRequest.current = null; };
  }, [active, editorOpen, selected?.id]);
  const [acknowledged, setAcknowledged] = useState(false);
  const [pending, setPending] = useState(null);
  const [localAction, setLocalAction] = useState(null);
  const [checkedIds, setCheckedIds] = useState([]);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [listNotice, setListNotice] = useState(null);
  const operation = useRef(false);
  const handledRequest = useRef(null);
  const selectAllRef = useRef(null);
  const lastCheckedRef = useRef(null);
  const shiftHeldRef = useRef(false);
  const dirty = !!selected && !!form && JSON.stringify(form) !== JSON.stringify(draftForm(selected));
  const full = data.drafts.length >= (data.maxDrafts ?? 50);
  const locked = !selected || selected.state !== 'draft';
  const sender = form?.account || defaultAccount;
  const live = useDraftRecipientCheck(editorOpen && !locked, sender, form?.to || '', form?.cc || '', form?.bcc || '');
  const denied = live?.matching?.rows.filter(row => row.blocked) || [];
  const attachmentCap = data.attachmentLimits?.[sender] ?? data.attachmentLimit ?? 20 * 1024 * 1024;
  const capLabel = draftAttachmentSize(attachmentCap);
  const summaries = React.useMemo(() => draftSummaries(data.drafts), [data.drafts, uiLanguage()]);
  const deletableDrafts = data.drafts.filter(draft => draft.state !== 'sending');
  const deletableIdSet = new Set(deletableDrafts.map(draft => draft.id));
  const activeCheckedIds = checkedIds.filter(draftId => deletableIdSet.has(draftId));
  const checkedSet = new Set(activeCheckedIds);
  const checkedDrafts = deletableDrafts.filter(draft => checkedSet.has(draft.id));
  const allDeletableChecked = deletableDrafts.length > 0 && activeCheckedIds.length === deletableDrafts.length;
  const someDeletableChecked = activeCheckedIds.length > 0 && activeCheckedIds.length < deletableDrafts.length;

  __stardustUpdatesGuard(React, "dsh-email.draft", { dirty, busy, retainOnClose: true });
  useEffect(() => { draftUiCache = { selected, form }; }, [selected, form]);
  useEffect(() => { if (active) void run(reload); }, [active]);
  useEffect(() => {
    const valid = new Set(data.drafts.filter(draft => draft.state !== 'sending').map(draft => draft.id));
    setCheckedIds(old => {
      const next = old.filter(draftId => valid.has(draftId));
      return next.length === old.length ? old : next;
    });
    if (lastCheckedRef.current && !valid.has(lastCheckedRef.current)) lastCheckedRef.current = null;
  }, [data.drafts]);
  useEffect(() => {
    if (batchDeleteOpen && (!active || activeCheckedIds.length === 0)) setBatchDeleteOpen(false);
  }, [batchDeleteOpen, active, activeCheckedIds.length]);
  useEffect(() => {
    const input = selectAllRef.current?.querySelector?.('input[type="checkbox"]');
    if (input) input.indeterminate = someDeletableChecked;
  }, [someDeletableChecked, active, data.drafts.length > 0]);
  useEffect(() => {
    if (!dirty) return;
    const guard = event => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);
  useEffect(() => {
    if (!composeRequest || handledRequest.current === composeRequest.id || busy || operation.current) return;
    handledRequest.current = composeRequest.id;
    requestSwitch(composeRequest.draftId ? { kind: 'open', id: composeRequest.draftId } : { kind: 'new', account: composeRequest.account });
    onComposeFinished();
  }, [composeRequest, busy, onComposeFinished]);

  async function reload() {
    const value = await draftApi('list');
    setData(value);
    return value;
  }

  async function run(action) {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (error) {
      setError(emailError(error));
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }

  function adopt(draft, resetMode = true) {
    closePolish();
    setSelected(draft);
    setForm(draftForm(draft));
    setData(old => ({ ...old, drafts: old.drafts.map(value => value.id === draft.id ? draft : value) }));
    if (resetMode) setMode(draft.html ? 'html' : 'text');
    setPreview(null);
    setAcknowledged(false);
    setLocalAction(null);
    setNotice('');
  }

  async function save({ refresh = true } = {}) {
    const value = await draftApi('update', { ...form, id: selected.id, revision: selected.revision });
    adopt(value, false);
    if (refresh) await reload();
    setNotice(dt('草稿已保存，邮件未发送。', 'Draft saved. No email was sent.'));
    return value;
  }

  async function switchTo(target) {
    if (target.kind === 'close') {
      setForm(draftForm(selected));
      setEditorOpen(false);
      setLocalAction(null);
      setPending(null);
      return;
    }

    const draft = target.kind === 'new'
      ? await draftApi('create', { account: target.account || '', to: '', cc: '', subject: '', text: '' })
      : await draftApi('get', { id: target.id });
    setBatchDeleteOpen(false);
    adopt(draft);
    setEditorOpen(true);
    setPending(null);
    await reload();
  }

  function requestSwitch(target) {
    if (target.kind === 'open' && target.id === selected?.id && dirty) {
      setBatchDeleteOpen(false);
      setEditorOpen(true);
      return;
    }
    if (dirty) { setBatchDeleteOpen(false); setPending(target); }
    else if (target.kind === 'close') { setEditorOpen(false); setLocalAction(null); }
    else void run(() => switchTo(target));
  }

  function change(field, value) {
    setForm(old => ({ ...old, [field]: value }));
    setPreview(null);
    setAcknowledged(false);
    setNotice('');
  }

  function changeMode(next) {
    setMode(next);
    if (next === 'preview' || locked) return;
    setForm(old => {
      if (next === 'html' && !old.html && old.text) return {
        ...old, html: '<p>' + old.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>') + '</p>',
      };
      if (next === 'text' && old.html) return { ...old, html: '', text: old.text || old.html.replace(/<[^>]*>/g, ' ') };
      return old;
    });
    setNotice('');
  }

  function cancelReview() {
    return run(async () => {
      await draftApi('cancelPreview', { id: selected.id });
      setPreview(null);
      setAcknowledged(false);
      setNotice(dt('预览已取消，邮件未发送。', 'Review cancelled. No email was sent.'));
    });
  }

  function confirmSend() {
    return run(async () => {
      try {
        const sendAt = preview.draft.sendAt;
        const value = await draftApi(sendAt ? 'schedule' : 'send', { id: selected.id, preview: preview.id, nonce: preview.nonce, confirmed: true, ...(sendAt ? { sendAt } : {}) });
        adopt(value.draft);
      } finally {
        setPreview(null);
        setAcknowledged(false);
        const fresh = await reload();
        const current = fresh.drafts.find(draft => draft.id === selected.id);
        if (current && current.state !== 'draft') adopt(current);
      }
    });
  }

  function review() {
    return run(async () => {
      const current = dirty ? await save({ refresh: false }) : selected;
      setPreview(await draftApi('preview', { id: current.id, revision: current.revision }));
      setAcknowledged(false);
      setNotice('');
    });
  }

  function upload(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length) return;
    return run(async () => {
      let current = dirty ? await save({ refresh: false }) : selected;
      const fresh = await draftApi('get', { id: current.id, revision: current.revision, checkAttachments: true });
      setData(old => ({ ...old, attachmentLimits: { ...old.attachmentLimits, [sender]: fresh.attachmentLimit } }));
      if (fresh.attachmentCount + files.length > 10) throw new Error(t("draft.attachmentCount"));
      const total = files.reduce((bytes, file) => bytes + file.size, fresh.attachmentSize);
      if (total > fresh.attachmentLimit) throw new Error(t("draft.attachmentTotal", { size: draftAttachmentSize(fresh.attachmentLimit) }));
      let added = 0;
      try {
        for (const file of files) {
          current = await draftApi('upload', { id: current.id, revision: current.revision }, file);
          adopt(current, false);
          added++;
        }
      } catch (error) {
        if (added) setNotice(dt('已确认添加 ', 'Added ') + added + dt(' 个附件；上传未全部完成，请核对已保存附件后再添加。', ' attachment(s); upload did not finish. Check the saved attachments before adding more.'));
        // Keep every confirmed upload and its new revision even when a later file fails.
        // An ambiguous failed request is never retried automatically.
        try {
          const refreshed = await reload();
          const latest = refreshed.drafts.find(draft => draft.id === current.id);
          // A response can be lost after the server committed an upload. Rebase
          // the editor on the returned revision so a deliberate retry can work.
          if (latest) adopt(latest, false);
        } catch { /* The upload failure remains the actionable error. */ }
        throw error;
      }
      setNotice(dt('附件已添加，尚未发送。请检查预览。', 'Attachments added. Review before sending.'));
    });
  }

  function confirmLocalAction() {
    return run(async () => {
      if (localAction === 'copy') {
        adopt(await draftApi('copy', { id: selected.id, revision: selected.revision, confirmed: true }));
      } else {
        const deletedId = selected.id;
        await draftApi('delete', { id: deletedId, revision: selected.revision, confirmed: true });
        setSelected(null);
        setForm(null);
        setEditorOpen(false);
        setLocalAction(null);
        setCheckedIds(old => old.filter(item => item !== deletedId));
        setListNotice(null);
      }
      await reload();
    });
  }

  function toggleDraftChecked(draftId, nextChecked) {
    const shift = shiftHeldRef.current;
    const anchorId = lastCheckedRef.current;
    shiftHeldRef.current = false;
    lastCheckedRef.current = draftId;
    setListNotice(null);
    setCheckedIds(old => {
      const current = new Set(old.filter(item => deletableIdSet.has(item)));
      if (shift && anchorId && deletableIdSet.has(anchorId)) {
        const ids = data.drafts.map(item => item.id);
        const start = ids.indexOf(anchorId);
        const end = ids.indexOf(draftId);
        if (start >= 0 && end >= 0) {
          const [lo, hi] = start <= end ? [start, end] : [end, start];
          for (let i = lo; i <= hi; i++) {
            if (!deletableIdSet.has(ids[i])) continue;
            if (nextChecked) current.add(ids[i]);
            else current.delete(ids[i]);
          }
          return [...current];
        }
      }
      if (nextChecked) current.add(draftId);
      else current.delete(draftId);
      return [...current];
    });
  }

  function toggleAllDrafts(nextChecked) {
    setListNotice(null);
    lastCheckedRef.current = null;
    setCheckedIds(nextChecked ? deletableDrafts.map(draft => draft.id) : []);
  }

  function confirmBatchDelete() {
    const targets = checkedDrafts.map(draft => ({ id: draft.id, revision: draft.revision }));
    if (!targets.length) { setBatchDeleteOpen(false); return; }
    return run(async () => {
      const result = await draftApi('deleteMany', { items: targets, confirmed: true });
      const removedIds = Array.isArray(result?.removed) ? result.removed : [];
      const skipped = Array.isArray(result?.skipped) ? result.skipped : [];
      const removedSet = new Set(removedIds);
      if (selected && removedSet.has(selected.id)) {
        setSelected(null);
        setForm(null);
        setPreview(null);
        setAcknowledged(false);
        setEditorOpen(false);
        setLocalAction(null);
        setPending(null);
        setNotice('');
      }
      if (removedIds.length > 0) {
        setData(old => ({ ...old, drafts: old.drafts.filter(draft => !removedSet.has(draft.id)) }));
      }
      setCheckedIds(old => old.filter(item => !removedSet.has(item)));
      setBatchDeleteOpen(false);
      await reload();
      if (removedIds.length > 0 && skipped.length === 0) {
        setListNotice({
          tone: 'success',
          text: removedIds.length === 1
            ? dt('已删除 1 份本地草稿。', 'Deleted 1 local draft.')
            : dt('已删除 ', 'Deleted ') + removedIds.length + dt(' 份本地草稿。', ' local drafts.'),
        });
      } else if (removedIds.length > 0 && skipped.length > 0) {
        setListNotice({
          tone: 'warn',
          text: (removedIds.length === 1
            ? dt('已删除 1 份本地草稿；', 'Deleted 1 local draft; ')
            : dt('已删除 ', 'Deleted ') + removedIds.length + dt(' 份本地草稿；', ' local drafts; ')) + skipped.length + dt(' 份因正在提交、已在别处修改或已被移除而跳过。', ' skipped because they are submitting, changed elsewhere, or already removed.'),
        });
      } else {
        setListNotice({
          tone: 'warn',
          text: dt('未删除任何草稿：所选草稿正在提交、已在别处修改或已被移除，已刷新列表。', 'No drafts were deleted: selected drafts are submitting, changed elsewhere, or already removed. List refreshed.'),
        });
      }
    });
  }

  function field(key, label, invalid) {
    const fieldId = id + '-' + key;
    return h('div', { className: draftCss.field },
      h('label', { htmlFor: fieldId }, label),
      h(W.Input, { id: fieldId, type: 'text', value: form[key], maxLength: key === 'subject' ? 500 : 4096,
        disabled: busy || locked || !!selected.reply && key === 'subject',
        'data-modal-autofocus': key === 'to' && !locked || undefined, 'aria-invalid': invalid || undefined,
        onChange: event => change(key, event.target.value) }));
  }

  /**
   * To/Cc keep the plain address string the backend already parses, but gain a
   * contact suggestion list: picking one completes the address and carries its
   * name into the header, so recipients see a person instead of a mailbox.
   */
  function recipientField(key, label, invalid) {
    const fieldId = id + '-' + key;
    return h('div', { className: draftCss.field },
      h('label', { htmlFor: fieldId }, label),
      h(RecipientField, {
        id: fieldId, label, value: form[key], invalid,
        disabled: busy || locked,
        modalAutofocus: key === 'to' && !locked,
        onChange: value => change(key, value),
      }));
  }

  const closeLabel = dt('关闭', 'Close');
  const reviewTitle = dt('发送前预览', 'Review before sending');
  const composeTitle = dt('写邮件', 'Compose');
  const files = selected?.attachments.filter(file => form?.attachments.includes(file.id)) || [];

  const isReply = selected?.reply && selected.reply.mode !== 'forward';
  function startPolish() {
    const parts = replyParts(form.text);
    setPolish({ ...parts, id: selected.id, revision: selected.revision, original: form.text, text: '', loading: false, error: '' });
  }
  async function suggest() {
    if (!polish || polishRequest.current || !polish.author) return;
    const ctrl = new AbortController();
    polishRequest.current = ctrl;
    setPolish({ ...polish, loading: true, error: '' });
    try {
      const value = await draftApi('polishReply', {
        id: polish.id, revision: polish.revision, text: polish.author, confirmed: true,
      }, undefined, ctrl.signal);
      if (polishRequest.current !== ctrl || ctrl.signal.aborted) return;
      if (!value?.text?.trim() || new TextEncoder().encode(value.text + polish.suffix).length > 102400) {
        throw new Error(dt('润色内容为空或过长，原文已保留。', 'The suggestion is empty or too long. Your text is unchanged.'));
      }
      setPolish({ ...polish, loading: false, text: value.text, error: '' });
    } catch (err) {
      if (polishRequest.current === ctrl && !ctrl.signal.aborted) setPolish({ ...polish, loading: false, error: emailError(err) });
    } finally {
      if (polishRequest.current === ctrl) polishRequest.current = null;
    }
  }
  const polishTitle = dt('AI 润色回复', 'Polish reply with AI');
  const polishCurrent = polish && !locked && selected?.id === polish.id && selected?.revision === polish.revision && form?.text === polish.original;
  const editor = editorOpen && polish && polishCurrent ? h(W.Dialog, {
    key: 'polish-reply', title: polishTitle, className: draftCss.composer, closeLabel, onClose: closePolish,
    footer: h(React.Fragment, null,
      h(W.Button, { onClick: closePolish }, polish.loading ? dt('取消润色','Cancel request') : dt('保留原文','Keep original')),
      polish.author && polish.author.length <= 12000 && !form.html ? h(W.Button, {
        disabled: polish.loading, variant: polish.text ? 'outline' : 'primary', onClick: suggest
      }, polish.loading ? dt('润色中…','Polishing…') : polish.text ? dt('重新润色','Try again') : dt('开始润色','Start polishing')) : null,
      polish.text ? h(W.Button, { variant: 'primary', disabled: polish.loading, onClick: () => {
        change('text', polish.text + polish.suffix);
        closePolish();
        setNotice(dt('已替换回复，尚未保存或发送。','Reply replaced. Not saved or sent.'));
      } }, dt('采用建议','Use suggestion')) : null)
  }, h('div', { className: draftCss.form },
    h('p', { className: draftCss.hint }, form.html
      ? dt('请先切换到纯文本，确认正文后再润色。','Switch to plain text and review the body before polishing.')
      : !polish.author ? dt('请先在原邮件引用上方写下回复。','Write your reply above the quoted message first.')
      : polish.author.length > 12000 ? dt('请将回复缩短到 12000 字符以内。','Shorten your reply to 12,000 characters.')
      : dt('点击开始后，仅将下方回复原文交给 DSH 默认模型。不会附加原信、收件人或附件。','Only the reply below goes to the default DSH model. Quoted mail, recipients and attachments are excluded.')),
    polish.error ? h(W.Status, { tone: 'error' }, polish.error) : null,
    polish.author && !form.html ? h('div', { className: draftCss.polishText },
      h('strong', null, dt('回复原文','Your reply')), h('p', null, polish.author)) : null,
    polish.text ? h('div', { className: draftCss.polishText, role: 'status' },
      h('strong', null, dt('润色建议','Suggested reply')), h('p', null, polish.text)) : null))
  : editorOpen && selected && form ? h(W.Dialog, {
    key: preview ? 'send-review' : 'draft-editor',
    title: preview ? reviewTitle : locked ? dt('草稿', 'Drafts') : composeTitle,
    className: draftCss.composer, closeLabel, busy,
    onClose: preview ? cancelReview : () => requestSwitch({ kind: 'close' }),
    footer: preview ? h(React.Fragment, null,
      h(W.Button, { disabled: busy, onClick: cancelReview }, dt('取消预览', 'Cancel review')),
      h(W.Button, { variant: 'primary', icon: preview.draft.sendAt ? 'clock' : 'send', disabled: busy || !acknowledged || dirty || preview.matching.blocked, onClick: confirmSend },
        busy ? dt('正在提交…', 'Submitting…') : preview.draft.sendAt ? dt('确认定时发送', 'Confirm scheduled send') : dt('确认发送', 'Confirm send')))
      : !locked ? h(React.Fragment, null,
        isReply ? h(W.Button, { disabled: busy, onClick: startPolish }, polishTitle) : null,
        h(W.Button, { disabled: busy || !dirty, onClick: () => run(save) }, dt('保存草稿', 'Save draft')),
        h(W.Button, { variant: 'primary', disabled: busy || !!denied.length, onClick: review }, dt('检查发送预览', 'Review before sending'))) : null,
  },
  preview ? h(React.Fragment, null, h(W.Status, { tone: 'error' }, error),
    h(DraftSendReview, { preview, busy, acknowledged, onAcknowledge: setAcknowledged })) :
    h('div', { className: draftCss.form },
      h(W.Status, { tone: 'error' }, error ? h(React.Fragment, null, error,
        h('div', { className: uiCss.actions }, h(W.Button, { disabled: busy, onClick: () => {
          const target = { kind: 'open', id: selected.id };
          if (dirty) setPending(target);
          else void run(() => switchTo(target));
        } }, dt('重新打开服务器版本', 'Reopen saved version')))) : null),
      h(W.Status, { tone: 'success' }, notice),
      h('p', { className: draftCss.hint, role: 'status' }, dirty ? dt('有未保存的编辑', 'Unsaved edits') : draftState(selected.state, selected.receipt)),
      selected.reply ? h(W.Status, null, dt('此草稿回复原邮件，保留会话关联与原文引用。请在引用上方填写回复，预览后再确认发送。', 'This draft replies in the original thread and includes a quoted copy. Write above the quote, then review and confirm before sending.')) : null,
      selected.requestId && selected.receipt?.submission?.transport !== 'graph' ? h('p', { className: draftCss.hint }, dt('请求编号：', 'Request ID: ') + selected.requestId + ' · ' + draftState(selected.state, selected.receipt)) : null,
      selected.error ? h(W.Status, { tone: 'warn' }, selected.error) : null,
      h('div', { className: draftCss.fields },
        h('div', { className: draftCss.field },
          h('label', { htmlFor: id + '-account' }, dt('发件账号', 'Sending account')),
          h(W.ChoiceMenu, { id: id + '-account', value: form.account, disabled: busy || locked || !!selected.reply,
            label: dt('发件账号', 'Sending account') + (sender ? ' · ' + sender : ''),
            items: [...(form.account ? [] : [{ id: '', label: sender || dt('请选择已配置账号', 'Choose a configured account'), disabled: true }]),
              ...data.accounts.map(name => ({ id: name, label: name }))],
            onChange: value => change('account', value) })),
        recipientField('to', dt('收件人 To', 'Recipients To'), denied.some(row => row.field === 'to')),
        recipientField('cc', dt('抄送 Cc', 'Copy Cc'), denied.some(row => row.field === 'cc')),
        recipientField('bcc', dt('密送 Bcc', 'Blind copy Bcc'), denied.some(row => row.field === 'bcc')),
        field('subject', dt('主题', 'Subject'))),
      denied.length ? h(W.Status, { tone: 'error' },
        dt('有收件人命中禁止规则，无法发送。请修改草稿或收件人规则。', 'A recipient is blocked. Change the draft or recipient rules before sending.'),
        h('ul', { className: draftCss.recipients }, denied.map(row => h('li', { key: row.field + row.address },
          (row.field === 'bcc' ? 'Bcc: ' : row.field === 'to' ? 'To: ' : 'Cc: ') + contactLabelOf(row.address) + ' · ' + row.value)))) : live?.error ? h(W.Status, { tone: 'warn' }, live.error) : null,
      h(DraftBodyEditor, { id, mode, setMode: changeMode, form, locked, busy, onChange: change }),
      !locked || selected.sendAt ? h(ScheduleDraftField, { key: selected.id, value: form.sendAt, disabled: locked || busy, onChange: value => change('sendAt', value) }) : null,
      selected.state === 'scheduled' ? h(W.Button, { disabled: busy, onClick: () => run(async () => {
        adopt(await draftApi('cancelSchedule', { id: selected.id, revision: selected.revision }));
        await reload();
      }) }, dt('取消定时并返回草稿','Cancel schedule and return to draft')) : null,
      files.length ? h('ul', { className: draftCss.fileList }, files.map(file => h('li', { key: file.id, className: draftCss.fileRow },
        h(W.Icon, { name: 'clip' }), h('span', null, file.filename),
        !locked ? h(W.Button, { variant: 'ghost', disabled: busy, 'aria-label': dt('移除附件 ', 'Remove attachment ') + file.filename,
          onClick: () => change('attachments', form.attachments.filter(id => id !== file.id)) }, dt('移除', 'Remove')) : null))) : null,
      !locked ? h('label', { className: draftCss.upload },
        h('span', { className: draftCss.hint }, dt('添加附件（最多 10 个 / 合计 ', 'Add attachments (up to 10 files / ') + capLabel + dt('）', ' total)')),
        h('input', { type: 'file', multiple: true, disabled: busy, 'aria-label': dt('添加附件', 'Add attachments'), onChange: upload })) : null,
      selected.receipt?.submission?.transport === 'graph' ? h(React.Fragment, null,
        h(W.Status, { tone: 'info' }, dt('已提交至 Microsoft Graph', 'Submitted to Microsoft Graph')),
        h('details', { className: draftCss.plainAlternative },
          h('summary', null, dt('提交详情', 'Submission details')),
          h('div', null, dt('Microsoft Graph 已受理请求（202）。', 'Microsoft Graph accepted the request (202).')),
          h('div', null, dt('提交目标：', 'Submitted recipients: ') + (selected.receipt.submission.recipients?.join(', ') || [selected.to, selected.cc, selected.bcc].filter(Boolean).join(', '))),
          h('div', null, dt('这是提交回执，不代表最终送达；该草稿不会再次发送。', 'This submission receipt does not confirm delivery. This draft will not send again.')),
          selected.requestId ? h('div', null, dt('请求编号：', 'Request ID: ') + selected.requestId) : null,
          selected.receipt.submission.requestId ? h('div', null, 'Graph request-id: ' + selected.receipt.submission.requestId) : null,
          selected.receipt.submission.clientRequestId ? h('div', null, 'client-request-id: ' + selected.receipt.submission.clientRequestId) : null,
          selected.receipt.submission.date ? h('div', null, 'UTC: ' + selected.receipt.submission.date) : null)) :
      selected.receipt ? h(W.Status, { tone: selected.receipt.rejected.length || selected.receipt.sentCopy?.status === 'failed' ? 'warn' : 'success' },
        (selected.receipt.rejected.length ? dt('部分地址被服务器拒绝，邮件不会自动重发。服务器接受：', 'Some addresses were rejected. This email will not retry automatically. Server accepted: ')
          : dt('服务器已返回回执，邮件不会再次发送。服务器接受：', 'Server receipt saved. This draft will not send again. Server accepted: ')) +
          (selected.receipt.accepted.join(', ') || dt('无', 'none')),
        h('div', null, dt('服务器拒绝：', 'Server rejected: ') + (selected.receipt.rejected.join(', ') || dt('无', 'none'))),
        h('div', null, dt('这是服务器提交结果，不代表已送达收件人的收件箱。', 'This confirms the server response, not delivery to the recipient inbox.')),
        selected.receipt.sentCopy ? h('div', null, selected.receipt.sentCopy.status === 'failed'
          ? dt('邮件已提交，但已发送副本未确认保存。不要重新发送邮件。', 'Email submitted, but the Sent copy was not confirmed. Do not resend the email.') + ' ' + (selected.receipt.sentCopy.error || '')
          : dt('已发送副本已保存到：', 'Sent copy saved to: ') + selected.receipt.sentCopy.folder) : null) : null,
      selected.state === 'uncertain' || selected.state === 'sending' ? h(W.Status, { tone: 'warn' },
        selected.error || dt('提交尚未留下回执。先核对邮箱，再刷新列表；不要重复发送。', 'No receipt yet. Check your mailbox, then refresh the list. Do not send again.')) : null,
      h('div', { className: uiCss.actions },
        h(W.Button, { variant: 'ghost', disabled: busy || full || selected.state === 'sending' || dirty, title: full ? t('draft.full') : undefined, onClick: () => setLocalAction('copy') }, dt('复制为新草稿', 'Copy to a new draft')),
        h(W.Button, { variant: 'danger', disabled: busy || selected.state === 'sending', onClick: () => setLocalAction('delete') }, dt('删除本地草稿', 'Delete local draft'))))) : null;

  const closing = pending?.kind === 'close';
  const pendingDialog = pending ? h(W.Dialog, {
    title: dt('有未保存的编辑', 'Unsaved edits'), closeLabel, busy, onClose: () => setPending(null),
    footer: h(React.Fragment, null,
      h(W.Button, { disabled: busy, onClick: () => setPending(null) }, dt('保留编辑', 'Keep editing')),
      h(W.Button, { variant: 'danger', disabled: busy, onClick: () => run(() => switchTo(pending)) },
        closing ? dt('放弃编辑并关闭', 'Discard edits and close') : dt('放弃编辑并切换', 'Discard edits and switch')),
      h(W.Button, { variant: 'primary', disabled: busy || locked, onClick: () => run(async () => { await save(); await switchTo(pending); }) },
        closing ? dt('保存并关闭', 'Save and close') : dt('保存并切换', 'Save and switch'))),
  }, h(W.Status, { tone: 'error' }, error), dt('当前草稿有未保存的编辑。', 'The current draft has unsaved edits.')) : null;

  const copy = localAction === 'copy';
  const localDialog = localAction ? h(W.Dialog, {
    title: copy ? dt('复制为新草稿', 'Copy to a new draft') : dt('删除本地草稿', 'Delete local draft'),
    closeLabel, busy, onClose: () => setLocalAction(null),
    footer: h(React.Fragment, null,
      h(W.Button, { disabled: busy, onClick: () => setLocalAction(null) }, dt('取消', 'Cancel')),
      h(W.Button, { variant: copy ? 'primary' : 'danger', disabled: busy, onClick: confirmLocalAction },
        copy ? dt('确认复制', 'Confirm copy') : dt('确认删除', 'Confirm delete'))),
  }, h(W.Status, { tone: 'error' }, error),
  copy ? dt('会复制内容及附件为一份新的未发送草稿。若上次已提交或结果不明，请先核对邮箱，避免重复投递。', 'Copies content and attachments to a new unsent draft. Check the mailbox first if the original was submitted or its result is uncertain.')
    : dt('只删除本地草稿与插件上传的附件副本；引用的原文件和邮箱中的邮件不会删除。', 'Deletes this local draft and plugin-uploaded copies. Original files and mailbox messages stay intact.')) : null;

  const checkedScheduledCount = checkedDrafts.filter(draft => draft.state === 'scheduled').length;
  const checkedIncludesDirty = Boolean(selected && dirty && checkedSet.has(selected.id));
  const batchPreviewItems = checkedDrafts.slice(0, 5);
  const batchHiddenCount = Math.max(0, checkedDrafts.length - batchPreviewItems.length);
  const batchDeleteDialog = batchDeleteOpen && checkedDrafts.length ? h(W.Dialog, {
    title: dt('批量删除本地草稿', 'Delete selected local drafts'),
    closeLabel, busy, onClose: () => { setBatchDeleteOpen(false); setError(''); },
    footer: h(React.Fragment, null,
      h(W.Button, { disabled: busy, onClick: () => { setBatchDeleteOpen(false); setError(''); } }, dt('取消', 'Cancel')),
      h(W.Button, { variant: 'danger', icon: 'trash', disabled: busy, onClick: confirmBatchDelete },
        dt('确认删除（', 'Confirm delete (') + checkedDrafts.length + dt('）', ')'))),
  },
  h(W.Status, { tone: 'error' }, error),
  h('p', { className: draftCss.hint },
    checkedDrafts.length === 1
      ? dt('即将删除所选 1 份本地草稿及插件上传的附件副本；引用的原文件和邮箱中的邮件不会删除。', 'Deletes 1 selected local draft and its plugin-uploaded copies. Original files and mailbox messages stay intact.')
      : dt('即将删除所选 ', 'Deletes ') + checkedDrafts.length + dt(' 份本地草稿及插件上传的附件副本；引用的原文件和邮箱中的邮件不会删除。', ' selected local drafts and their plugin-uploaded copies. Original files and mailbox messages stay intact.')),
  checkedScheduledCount > 0 ? h(W.Status, { tone: 'warn' }, dt('其中包含定时发送中的草稿，删除后将取消对应的定时发送。', 'Includes scheduled drafts; deleting them cancels those scheduled sends.')) : null,
  checkedIncludesDirty ? h(W.Status, { tone: 'warn' }, dt('包含当前有未保存编辑的草稿，删除后未保存内容将一并丢弃。', 'Includes a draft with unsaved edits, which will be discarded.')) : null,
  h('ul', { className: draftCss.batchSummary },
    batchPreviewItems.map(draft => h('li', { key: draft.id },
      renderDraftSummary(draft, summaries.get(draft.id), selected?.id === draft.id && dirty))),
    batchHiddenCount > 0 ? h('li', { key: 'more', className: draftCss.hint },
      batchHiddenCount === 1
        ? dt('以及其余 1 份草稿', 'And 1 more draft')
        : dt('以及其余 ', 'And ') + batchHiddenCount + dt(' 份草稿', ' more drafts')) : null)) : null;

  return h(React.Fragment, null,
    active ? h('section', { className: draftCss.drafts, 'aria-label': dt('邮件草稿', 'Email drafts') },
      h('header', { className: draftCss.toolbar },
        h('h2', { 'data-dsh-serif': '' }, dt('本地草稿', 'Local drafts') + ' · ' + data.drafts.length + ' / ' + (data.maxDrafts ?? 50)),
        h(W.Button, { icon: 'refresh', 'aria-busy': busy || undefined, disabled: busy, onClick: () => { setListNotice(null); void run(reload); } }, dt('刷新列表', 'Refresh list'))),
      h('p', { className: draftCss.hint }, dt('草稿只保存在本机。模型可用 email_draft 准备内容，你在这里编辑、预览和确认发送。添加附件或检查发送预览时会自动保存编辑。', 'Drafts stay on this device. Ask the model to prepare one with email_draft, then edit, review and confirm here. Adding attachments or reviewing a send saves your edits automatically.')),
      full ? h(W.Status, { tone: 'warning' }, t('draft.full')) : null,
      !editorOpen && !batchDeleteOpen ? h(W.Status, { tone: 'error' }, error) : null,
      !editorOpen && !batchDeleteOpen && listNotice ? h(W.Status, { tone: listNotice.tone }, listNotice.text) : null,
      data.drafts.length ? h('div', { className: draftCss.draftList, 'data-dsh-card': '' },
        h('div', { className: draftCss.batchBar },
          h('div', { className: draftCss.batchSelect },
            h('span', { ref: selectAllRef, className: draftCss.checkHit },
              h(W.Checkbox, {
                label: activeCheckedIds.length > 0
                  ? dt('全选', 'Select all') + ' · ' + activeCheckedIds.length + ' / ' + deletableDrafts.length
                  : dt('全选', 'Select all'),
                checked: allDeletableChecked,
                disabled: busy || deletableDrafts.length === 0,
                onChange: toggleAllDrafts,
              })),
            activeCheckedIds.length > 0 ? h(W.Button, {
              variant: 'ghost',
              disabled: busy,
              onClick: () => toggleAllDrafts(false),
            }, dt('取消选择', 'Clear selection')) : null),
          h(W.Button, {
            variant: 'danger',
            icon: 'trash',
            disabled: busy || activeCheckedIds.length === 0,
            onClick: () => { setError(''); setListNotice(null); setBatchDeleteOpen(true); },
          }, activeCheckedIds.length > 0
            ? dt('批量删除（', 'Delete selected (') + activeCheckedIds.length + dt('）', ')')
            : dt('批量删除', 'Delete selected'))),
        data.drafts.map(draft => {
          const summary = summaries.get(draft.id);
          const isChecked = checkedSet.has(draft.id);
          const isSending = draft.state === 'sending';
          return h('div', {
            key: draft.id,
            className: draftCss.draftRow,
            'data-dsh-row': '',
            'data-active': selected?.id === draft.id ? 'true' : 'false',
            'data-checked': isChecked ? 'true' : 'false',
          },
          h('span', {
            className: draftCss.checkHit,
            onPointerDownCapture: event => { shiftHeldRef.current = !(busy || isSending) && Boolean(event.shiftKey); },
            onKeyDownCapture: event => { if (event.key === ' ' || event.key === 'Enter') shiftHeldRef.current = !(busy || isSending) && Boolean(event.shiftKey); },
            onClickCapture: event => { if (!(busy || isSending) && event.shiftKey) shiftHeldRef.current = true; },
          }, h(W.Checkbox, {
            hiddenLabel: true,
            label: dt('选择草稿：', 'Select draft: ') + [summary.title, summary.tag, summary.recipient, summary.date].filter(Boolean).join(' · '),
            checked: isChecked,
            disabled: busy || isSending,
            onChange: value => toggleDraftChecked(draft.id, value),
          })),
          h('span', { className: 'dsh-pixel-cursor', 'aria-hidden': 'true' }, '▶'),
          h(W.Button, {
            variant: 'ghost',
            className: draftCss.draftOpen,
            disabled: busy,
            onClick: () => { setListNotice(null); requestSwitch({ kind: 'open', id: draft.id }); },
          },
          renderDraftSummary(draft, summary, selected?.id === draft.id && dirty)));
        }))
        : h(W.Empty, { title: dt('还没有草稿', 'No drafts yet'), icon: 'mail' }, dt('点击上方“写邮件”开始。', 'Choose Compose above to begin.'))) :
      !editorOpen && error && !pending && !batchDeleteOpen ? h(W.Dialog, { title: composeTitle, closeLabel, onClose: () => setError('') }, h(W.Status, { tone: 'error' }, error)) : null,
    editor, pendingDialog, localDialog, batchDeleteDialog);
}
