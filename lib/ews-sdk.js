import shapes from './ews-shapes.json' with { type: 'json' };
import { esc } from './ews-xml.js';
// Single pass: neither XML markup nor a second template variable supplied
// inside a mailbox, message id or search string can be interpreted as syntax.
function render(shape, fields) {
    return shape.replace(/\{\{([a-z]+)\}\}/g, (_match, key) => {
        if (!Object.hasOwn(fields, key))
            throw new Error('Unknown EWS request field');
        return fields[key];
    });
}
export function folder(mailbox, ref) {
    if ('id' in ref)
        return render(shapes.folderById, { id: esc(ref.id) });
    if (!Object.hasOwn(shapes.special, ref.distinguished))
        throw new Error('Unknown Exchange folder');
    return render(shapes.special[ref.distinguished], { mailbox: esc(mailbox) });
}
export function getFolders(mailbox, folders) {
    return render(shapes.folders, { ids: folders.map(ref => folder(mailbox, ref)).join('') });
}
export function findFolders(mailbox, offset) {
    return render(shapes.tree, { mailbox: esc(mailbox), offset: String(offset) });
}
export function findItems(mailbox, ref, limit, offset, conditions) {
    // Only the internal EWS search compiler supplies these escaped predicates.
    const filter = conditions.length === 1 ? conditions[0] : '<t:And>' + conditions.join('') + '</t:And>';
    return render(conditions.length ? shapes.filtered : shapes.list, {
        folder: folder(mailbox, ref), top: String(limit), offset: String(offset), filter,
    });
}
export function getItems(ids, mode) {
    return render(shapes.items[mode], { ids: ids.map(id => render(shapes.itemById, { id: esc(id) })).join('') });
}
