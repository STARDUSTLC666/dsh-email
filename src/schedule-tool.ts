import type { EmailDraftBackend } from './draft-web.js';
import type { EmailToolDefinition } from './tools.js';
import { scheduledTime } from './scheduled-time.js';
type Backend = Pick<EmailDraftBackend, 'action' | 'store' | 'approveSchedule' | 'executeSchedule'>;
/** Uses the same host approval pipeline as immediate mail; no reusable public grant. */
export function installScheduleApproval(ctx: any, backend: Backend): void {
    ctx.on('tools/pre-execute', async (exec: any, next: () => Promise<any>) => {
        if (exec.name !== 'email_schedule' || exec.arguments?.action !== 'schedule')
            return next();
        try { return await backend.approveSchedule(exec,next,ctx.get('approval')); }
        catch (error) {
            if ((error as {code?:string} | null)?.code === 'FILE_ACCESS_DENIED')
                return {kind:'deny',reason:'定时发送无法访问附件，请检查当前会话工作目录和允许访问的目录。'};
            return {kind:'deny',reason:'定时发送尚未确认或草稿已改变，请重新确认。'};
        }
    }, { prepend: true });
}
export function scheduleTool(backend: Backend): EmailToolDefinition {
    return {
        name: 'email_schedule', description: 'Manage confirmed scheduled emails on this DSH host. First create an email_draft, then schedule its id at an explicit ISO 8601 timezone-qualified sendAt. Scheduling always asks for approval; list/cancel never send. DSH must stay running; missed times after restart require a new confirmation. Never retry an uncertain send automatically.',
        parameters: { type: 'object', properties: { action: { type: 'string', enum: ['schedule', 'list', 'cancel'] }, id: { type: 'string' }, revision: { type: 'integer' }, sendAt: { type: 'string', description: 'ISO 8601 with explicit timezone, at least 30 seconds ahead' } }, required: ['action'], additionalProperties: false },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args: any, value: any) => [{ type: 'text', text: value.draft?.state === 'scheduled' ? '已确认定时发送：' + value.draft.sendAt + '。请保持 DSH 运行。' : value.draft?.state === 'draft' ? '定时已取消，邮件未发送。' : '定时邮件：' + JSON.stringify(value.drafts || []) }] },
        timeoutMs: 60000,
        async execute(input: any, exec: any) {
            if (input.action === 'list')
                return { drafts: (await backend.store.list()).filter(d => ['scheduled', 'sending', 'uncertain'].includes(d.state)).map(d => ({ id: d.id, revision: d.revision, state: d.state, sendAt: d.sendAt, account: d.account, to: d.to, subject: d.subject, error: d.error })) };
            if (input.action === 'cancel') {
                const d = await backend.store.get(input.id);
                return { draft: await backend.action({ action: 'cancelSchedule', id: d.id, revision: input.revision ?? d.revision }, exec?.signal) };
            }
            if (input.action !== 'schedule')
                throw new Error('请选择 schedule、list 或 cancel');
            return backend.executeSchedule(input,exec);
        },
    };
}
