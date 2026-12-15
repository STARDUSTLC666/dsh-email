import { constants } from 'node:fs';
import { open as fsOpen, realpath, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { inspectMailInvocation } from './approval.js';
const snapshots = new WeakMap();
const snapshotBatches = new WeakMap();
const CHUNK_SIZE = 64 * 1024;
const BODY_FILE_LIMIT = 256 * 1024;
const AGENTMAIL_FILE_LIMIT = 4 * 1024 * 1024;
function fileError(code, message) {
    return Object.assign(new Error(message), { code });
}
function authorizationError() {
    return fileError('AUTHORIZATION_REQUIRED', 'A current host-backed mail invocation is required');
}
function comparePath(a, b) {
    const left = resolve(a), right = resolve(b);
    return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}
function isWithin(root, target) {
    const rel = relative(resolve(root), resolve(target));
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}
function assertSafeName(value) {
    const normalized = value.split(String.fromCharCode(92)).join('/');
    if (normalized.startsWith('//./') || normalized.startsWith('//?/') || normalized.startsWith('/??/')) {
        throw fileError('FILE_ACCESS_DENIED', 'Device paths are not allowed');
    }
    if (normalized.split('/').includes('..'))
        throw fileError('FILE_ACCESS_DENIED', 'Path traversal is not allowed');
    if (normalized.replace(/^[a-z]:[/]/i, '/').includes(':'))
        throw fileError('FILE_ACCESS_DENIED', 'Alternate data streams are not allowed');
    for (const component of normalized.replace(/^[a-z]:/i, '').split('/')) {
        if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.].*)?$/i.test(component)) {
            throw fileError('FILE_ACCESS_DENIED', 'Device names are not allowed');
        }
    }
}
function inputPath(raw, workspace) {
    assertSafeName(raw);
    if (!isAbsolute(raw) && !workspace)
        throw fileError('FILE_ACCESS_DENIED', 'Relative paths require an approved workspace');
    return resolve(workspace ?? '', raw);
}
function approvedPath(candidate, binding) {
    return binding.paths.some(path => {
        try {
            return comparePath(inputPath(path, binding.workspace), candidate);
        }
        catch {
            return false;
        }
    });
}
function sameObject(a, b) {
    if (a.dev !== 0 && b.dev !== 0 && a.ino !== 0 && b.ino !== 0)
        return a.dev === b.dev && a.ino === b.ino;
    return a.isFile() === b.isFile() && a.isDirectory() === b.isDirectory()
        && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function sameVersion(a, b) {
    return sameObject(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
async function assertRoots(binding) {
    const resolvedRoots = [];
    for (const root of binding.roots) {
        let current;
        let info;
        try {
            current = await realpath(root.path);
            info = await stat(current);
        }
        catch {
            throw fileError('FILE_CHANGED', 'An approved file root is no longer available');
        }
        if (!comparePath(current, root.resolved) || !sameObject(root.identity, info) || !info.isDirectory()) {
            throw fileError('FILE_CHANGED', 'An approved file root changed after confirmation');
        }
        resolvedRoots.push(root.resolved);
    }
    return resolvedRoots;
}
function makeSnapshot(context, filename, bytes) {
    const stored = Buffer.from(bytes);
    const data = { context, filename, bytes: stored, sha256: createHash('sha256').update(stored).digest('hex'), size: stored.length };
    const snapshot = {};
    Object.defineProperties(snapshot, {
        filename: { enumerable: true, get: () => data.filename },
        content: { enumerable: true, get: () => Buffer.from(data.bytes) },
        sha256: { enumerable: true, get: () => data.sha256 },
        size: { enumerable: true, get: () => data.size },
    });
    Object.freeze(snapshot);
    snapshots.set(snapshot, data);
    return snapshot;
}
/** Internal bridge: returns independent frozen snapshots only for reader-minted objects bound to this invocation. */
export function copyAuthenticSnapshots(files, context) {
    if (!Array.isArray(files) || !context || typeof context !== 'object' || snapshotBatches.get(files) !== context)
        throw authorizationError();
    const copied = [];
    for (const file of files) {
        const data = file && typeof file === 'object' ? snapshots.get(file) : undefined;
        if (!data || data.context !== context)
            throw authorizationError();
        copied.push(makeSnapshot(context, data.filename, data.bytes));
    }
    return Object.freeze(copied);
}
function sameList(a, b) {
    return a.length === b.length && a.every((value, index) => value === b[index]);
}
function bodyFilePaths(binding) {
    const intent = binding.intent;
    const active = [], overridden = [];
    for (const [inline, path] of [[intent.text, intent.textFile], [intent.html, intent.htmlFile]]) {
        if (typeof path !== 'string' || !path.trim())
            continue;
        (typeof inline === 'string' && inline.trim() ? overridden : active).push(path);
    }
    return { active, overridden };
}
/** Check every resolved component; a link must stay within the approved root union. */
async function resolveScopedTarget(candidate, binding, roots) {
    const lexicalRoots = binding.roots.flatMap(root => [resolve(root.path), root.resolved])
        .filter(root => isWithin(root, candidate)).sort((a, b) => b.length - a.length);
    const root = lexicalRoots[0];
    if (!root)
        throw fileError('FILE_ACCESS_DENIED', 'The requested path is outside approved roots');
    let cursor = root;
    let resolved = await realpath(cursor);
    if (!roots.some(allowed => isWithin(allowed, resolved)))
        throw fileError('FILE_ACCESS_DENIED', 'The approved root changed');
    for (const component of relative(root, candidate).split(sep).filter(Boolean)) {
        cursor = resolve(cursor, component);
        resolved = await realpath(cursor);
        if (!roots.some(allowed => isWithin(allowed, resolved)))
            throw fileError('FILE_ACCESS_DENIED', 'A path component leaves approved roots');
    }
    return resolved;
}
/** Node path checks detect observed swaps; they do not provide kernel-atomic path confinement. */
export function createScopedFileReader(options = {}) {
    const openFile = options.open ?? fsOpen;
    return {
        async snapshot(paths, policy, context, signal) {
            const binding = await inspectMailInvocation(context);
            const invocation = context;
            if (!policy || !Array.isArray(paths) || !Array.isArray(policy.allowedDirectories)
                || !Number.isSafeInteger(policy.maxBytes) || policy.maxBytes < 0
                || !Number.isSafeInteger(policy.maxFiles) || policy.maxFiles < 1
                || policy.workspace !== binding.workspace || !sameList(policy.allowedDirectories, binding.allowedDirectories)) {
                throw authorizationError();
            }
            const intent = binding.intent;
            const attachments = intent.attachments;
            if (attachments !== undefined && (!Array.isArray(attachments) || !attachments.every(path => typeof path === 'string' && path.trim())))
                throw authorizationError();
            if (Array.isArray(attachments) && attachments.length > policy.maxFiles)
                throw fileError('FILE_COUNT_LIMIT', 'The file count limit was exceeded');
            const roots = await assertRoots(binding);
            if (roots.length === 0 && paths.length)
                throw fileError('FILE_ACCESS_DENIED', 'No approved file roots are configured');
            const requestedPaths = Object.freeze([...paths]);
            const bodies = bodyFilePaths(binding);
            // Canonical targets may serve both body fields and multiple approved attachment uses.
            const uses = [];
            const sources = [];
            const resolveUse = async (raw) => {
                signal?.throwIfAborted();
                if (typeof raw !== 'string' || !raw.trim())
                    throw fileError('FILE_ACCESS_DENIED', 'Invalid file path');
                const candidate = inputPath(raw, binding.workspace);
                if (!approvedPath(candidate, binding))
                    throw fileError('FILE_ACCESS_DENIED', 'The file path was not part of the approved request');
                // A source keeps its original role/target binding across later alias resolutions.
                const source = sources.find(item => comparePath(item.candidate, candidate));
                if (source)
                    return source;
                let target;
                try {
                    target = await resolveScopedTarget(candidate, binding, roots);
                }
                catch (error) {
                    if (error?.code === 'FILE_ACCESS_DENIED')
                        throw error;
                    throw fileError('FILE_ACCESS_DENIED', 'The requested file does not exist or cannot be resolved');
                }
                let use = uses.find(item => comparePath(item.target, target));
                if (!use) {
                    use = { target, body: false, attachments: 0 };
                    uses.push(use);
                }
                const registered = { candidate, use };
                sources.push(registered);
                return registered;
            };
            for (const path of bodies.active)
                (await resolveUse(path)).use.body = true;
            const names = policy.attachmentNames;
            if (names !== undefined && (!Array.isArray(names) || !Array.isArray(attachments) || names.length !== attachments.length
                || names.some(name => typeof name !== 'string' || !name.trim() || name.length > 160)))
                throw authorizationError();
            if (Array.isArray(attachments))
                for (const [index, path] of attachments.entries()) {
                    const use = (await resolveUse(path)).use;
                    use.attachments++;
                    if (names?.[index] && use.attachmentName === undefined)
                        use.attachmentName = names[index];
                }
            const reads = [];
            for (const raw of requestedPaths) {
                const overridden = bodies.overridden.some(path => {
                    try {
                        return comparePath(inputPath(path, binding.workspace), inputPath(raw, binding.workspace));
                    }
                    catch {
                        return false;
                    }
                });
                let read;
                try {
                    read = await resolveUse(raw);
                }
                catch (error) {
                    // An overridden body file is not read unless it is also an approved attachment.
                    if (overridden && !bodies.active.includes(raw) && !(Array.isArray(attachments) && attachments.includes(raw)))
                        continue;
                    throw error;
                }
                if (!read.use.body && !read.use.attachments && overridden)
                    continue;
                if (attachments === undefined && !read.use.body)
                    read.use.attachments++;
                if (!read.use.body && !read.use.attachments)
                    throw fileError('FILE_ACCESS_DENIED', 'The file has no approved body or attachment use');
                reads.push(read);
            }
            if (uses.reduce((count, use) => count + use.attachments, 0) > policy.maxFiles)
                throw fileError('FILE_COUNT_LIMIT', 'The file count limit was exceeded');
            // Recheck even sources omitted from deduplicated snapshot paths.
            for (const { candidate, use } of sources) {
                let currentTarget;
                try {
                    currentTarget = await resolveScopedTarget(candidate, binding, roots);
                }
                catch {
                    throw fileError('FILE_CHANGED', 'An approved source path changed before reading');
                }
                if (!comparePath(use.target, currentTarget))
                    throw fileError('FILE_CHANGED', 'An approved source path changed before reading');
            }
            const attachmentLimit = Math.min(policy.maxBytes, binding.transport === 'agentmail' ? AGENTMAIL_FILE_LIMIT : policy.maxBytes);
            const results = [];
            let attachmentBytes = 0;
            for (const { candidate, use } of reads) {
                signal?.throwIfAborted();
                await assertRoots(binding);
                let resolvedTarget;
                let before;
                try {
                    resolvedTarget = await resolveScopedTarget(candidate, binding, roots);
                    before = await stat(resolvedTarget);
                }
                catch (error) {
                    if (error?.code === 'FILE_ACCESS_DENIED')
                        throw error;
                    throw fileError('FILE_ACCESS_DENIED', 'The requested file does not exist or cannot be resolved');
                }
                if (!roots.some(root => isWithin(root, resolvedTarget)) || !before.isFile()) {
                    throw fileError('FILE_ACCESS_DENIED', 'Only regular files within approved roots may be read');
                }
                if (!comparePath(use.target, resolvedTarget) || (use.size !== undefined && use.size !== before.size))
                    throw fileError('FILE_CHANGED', 'An approved file use changed before reading');
                const charge = use.size === undefined ? use.attachments : 0;
                const attachmentRemaining = charge ? Math.floor((attachmentLimit - attachmentBytes) / charge) : Infinity;
                const maxForFile = Math.min(use.body ? BODY_FILE_LIMIT : Infinity, attachmentRemaining, use.size ?? Infinity);
                if (before.size > maxForFile)
                    throw fileError('FILE_TOO_LARGE', 'The file exceeds its approved byte limit');
                signal?.throwIfAborted();
                let flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
                if (typeof constants.O_NOFOLLOW === 'number')
                    flags |= constants.O_NOFOLLOW;
                let handle;
                try {
                    handle = await openFile(resolvedTarget, flags);
                }
                catch {
                    throw fileError('FILE_ACCESS_DENIED', 'The approved file could not be opened');
                }
                try {
                    const opened = await handle.stat();
                    if (!opened.isFile() || !sameVersion(before, opened))
                        throw fileError('FILE_CHANGED', 'The file changed between validation and open');
                    signal?.throwIfAborted();
                    let currentPath;
                    let currentStat;
                    try {
                        await assertRoots(binding);
                        currentPath = await resolveScopedTarget(candidate, binding, roots);
                        currentStat = await stat(resolvedTarget);
                    }
                    catch {
                        throw fileError('FILE_CHANGED', 'The approved path changed before reading');
                    }
                    if (!comparePath(currentPath, resolvedTarget) || !sameObject(opened, currentStat))
                        throw fileError('FILE_CHANGED', 'The approved path changed before reading');
                    const pieces = [];
                    let size = 0;
                    for (;;) {
                        signal?.throwIfAborted();
                        const allowance = maxForFile - size;
                        const buffer = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, Math.max(1, allowance + 1)));
                        const result = await handle.read(buffer, 0, buffer.length, size);
                        if (result.bytesRead === 0)
                            break;
                        size += result.bytesRead;
                        if (size > maxForFile) {
                            throw fileError('FILE_TOO_LARGE', 'The file snapshot exceeded its byte limit');
                        }
                        pieces.push(Buffer.from(buffer.subarray(0, result.bytesRead)));
                    }
                    signal?.throwIfAborted();
                    const afterHandle = await handle.stat();
                    let afterPath;
                    let afterPathStat;
                    try {
                        await assertRoots(binding);
                        afterPath = await resolveScopedTarget(candidate, binding, roots);
                        afterPathStat = await stat(resolvedTarget);
                    }
                    catch {
                        throw fileError('FILE_CHANGED', 'The approved path changed during reading');
                    }
                    if (!comparePath(afterPath, resolvedTarget) || !sameVersion(opened, afterHandle) || !sameObject(afterHandle, afterPathStat)) {
                        throw fileError('FILE_CHANGED', 'The file or path changed during reading');
                    }
                    if (size !== afterHandle.size)
                        throw fileError('FILE_CHANGED', 'The file size changed during reading');
                    // A deduplicated snapshot still pays once per approved attachment occurrence.
                    if (use.size === undefined) {
                        attachmentBytes += size * use.attachments;
                        use.size = size;
                    }
                    results.push(makeSnapshot(invocation, use.attachmentName ?? basename(candidate), Buffer.concat(pieces, size)));
                }
                finally {
                    await handle.close();
                }
            }
            signal?.throwIfAborted();
            await inspectMailInvocation(context);
            const batch = Object.freeze(results);
            snapshotBatches.set(batch, invocation);
            return batch;
        },
    };
}
