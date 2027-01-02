import ews from 'ews-javascript-api';
import { writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'

// Generate EWS read shapes with the real SDK, without shipping a second
// authentication stack or any of its legacy network dependencies.
const esc = value => value // generator inputs below are exclusively fixed sentinels

const known = {
    msgfolderroot: ews.WellKnownFolderName.MsgFolderRoot,
    inbox: ews.WellKnownFolderName.Inbox,
    drafts: ews.WellKnownFolderName.Drafts,
    deleteditems: ews.WellKnownFolderName.DeletedItems,
    sentitems: ews.WellKnownFolderName.SentItems,
    junkemail: ews.WellKnownFolderName.JunkEmail,
};
function folder(mailbox, ref) {
    // The SDK's XML writer writes these values verbatim.
    if ('id' in ref)
        return new ews.FolderId(esc(ref.id));
    if (!Object.hasOwn(known, ref.distinguished))
        throw new Error('Unknown Exchange folder');
    return new ews.FolderId(known[ref.distinguished], new ews.Mailbox(esc(mailbox)));
}
function serialize(service, req) {
    const writer = new ews.EwsServiceXmlWriter(service);
    req.WriteBodyToXml(writer);
    return writer.GetXML().replace(/ xmlns:[mt]="http:\/\/schemas\.microsoft\.com\/exchange\/services\/2006\/(?:types|messages)"/g, '')
}
function exchange() {
    return new ews.ExchangeService(ews.ExchangeVersion.Exchange2013_SP1);
}
function getFolders(mailbox, folders) {
    const service = exchange();
    const req = new ews.GetFolderRequest(service, ews.ServiceErrorHandling.ReturnErrors);
    const fields = ews.FolderSchema;
    req.FolderIds.AddRange(folders.map(ref => folder(mailbox, ref)));
    req.PropertySet = new ews.PropertySet(ews.BasePropertySet.IdOnly, [fields.DisplayName, fields.UnreadCount, fields.TotalCount]);
    return serialize(service, req);
}
function findFolders(mailbox, offset) {
    const service = exchange();
    const req = new ews.FindFolderRequest(service, ews.ServiceErrorHandling.ThrowOnError);
    req.ParentFolderIds.Add(folder(mailbox, { distinguished: 'msgfolderroot' }));
    const view = new ews.FolderView(1000, offset, ews.OffsetBasePoint.Beginning);
    view.Traversal = ews.FolderTraversal.Deep;
    // Work around 0.15.3's removed util.isNullOrUndefined call on Node 24,
    // scoped to this one MAPI property. Never patch process-wide Node globals.
    const hidden = Object.assign(new ews.ExtendedPropertyDefinition(0x10f4, ews.MapiPropertyType.Boolean), {
        WriteAttributesToXml(writer) {
            writer.WriteAttributeValue('PropertyTag', '0x10F4');
            writer.WriteAttributeValue('PropertyType', 'Boolean');
        },
    });
    const fields = ews.FolderSchema;
    view.PropertySet = new ews.PropertySet(ews.BasePropertySet.IdOnly, [fields.DisplayName, fields.ParentFolderId, fields.FolderClass, fields.UnreadCount, hidden]);
    req.View = view;
    return serialize(service, req);
}
function findItems(mailbox, ref, limit, offset, conditions) {
    const service = exchange();
    const req = new ews.FindItemRequest(service, ews.ServiceErrorHandling.ThrowOnError);
    req.ParentFolderIds.Add(folder(mailbox, ref));
    const view = new ews.ItemView(limit, offset, ews.OffsetBasePoint.Beginning);
    const msg = ews.EmailMessageSchema, item = ews.ItemSchema;
    view.PropertySet = new ews.PropertySet(ews.BasePropertySet.IdOnly, [item.Subject, msg.From, item.DateTimeReceived, msg.IsRead, item.HasAttachments, item.Size, item.Flag]);
    view.OrderBy.Add(item.DateTimeReceived, ews.SortDirection.Descending);
    req.View = view;
    // Conditions are built internally from escaped constants and fixed field
    // names. This preserves extended sender tags and their server fallback.
    if (conditions.length)
        req.SearchFilter = {
            WriteToXml(writer) {
                writer.WriteValue(conditions.length === 1 ? conditions[0] : '<t:And>' + conditions.join('') + '</t:And>', 'Restriction');
            },
        };
    return serialize(service, req);
}
function getItems(ids, mode) {
    const service = exchange();
    const req = new ews.GetItemRequest(service, ews.ServiceErrorHandling.ReturnErrors);
    req.ItemIds.AddRange(ids.map(id => new ews.ItemId(esc(id))));
    const fields = mode === 'subject' ? [ews.ItemSchema.Subject] : mode === 'flags'
        ? [ews.EmailMessageSchema.IsRead, ews.ItemSchema.Flag] : [ews.EmailMessageSchema.IsRead];
    req.PropertySet = new ews.PropertySet(ews.BasePropertySet.IdOnly, fields);
    const body = serialize(service, req);
    if (mode !== 'message')
        return body;
    // The JS SDK omits IncludeMimeContent from its item shape. Keep the
    // original MIME wire format for reply threading, attachments and inline IDs.
    const end = '</t:BaseShape>';
    if (!body.includes(end))
        throw new Error('Unsupported EWS message shape');
    return body.replace(end, end + '<t:IncludeMimeContent>true</t:IncludeMimeContent>');
}

function slot(xml, old, name) {
    assert.equal(xml.split(old).length, 2, 'EWS shape changed: ' + name)
    return xml.replace(old, '{{' + name + '}}')
}
const mailbox = '{{mailbox}}'
const ref = {id: '{{id}}'}
const element = (s, re) => {
    const part = s.match(re)?.[0]
    assert.ok(part, 'EWS request element missing')
    return part
}
const folderRequest = getFolders(mailbox, [ref])
const folderById = element(folderRequest, /<t:FolderId [^>]*><\/t:FolderId>/)
const special = Object.fromEntries(Object.keys(known).map(distinguished => [
    distinguished,
    element(getFolders(mailbox,[{distinguished}]), /<t:DistinguishedFolderId .*?<\/t:DistinguishedFolderId>/),
]))
const itemById = element(getItems(['{{id}}'],'flags'), /<t:ItemId [^>]*><\/t:ItemId>/)
const items = Object.fromEntries(['flags','subject','message'].map(mode => [
    mode, slot(getItems(['{{id}}'],mode),itemById,'ids')
]))
function list(filtered) {
    const xml = findItems(mailbox, ref, 731, 652, filtered ? ['{{filter}}'] : [])
    return slot(slot(slot(xml, folderById, 'folder'), '731', 'top'), '652', 'offset')
}
const shapes = {
    special, folderById, itemById, items, folders: slot(folderRequest,folderById,'ids'),
    tree: slot(findFolders(mailbox,652),'652','offset'), list: list(false), filtered: list(true),
}
writeFileSync(new URL('../src/ews-shapes.json', import.meta.url), JSON.stringify(shapes,null,2)+'\n')
