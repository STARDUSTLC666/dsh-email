export type FolderRef = {
    id: string;
} | {
    distinguished: string;
};
export declare function folder(mailbox: string, ref: FolderRef): string;
export declare function getFolders(mailbox: string, folders: FolderRef[]): string;
export declare function findFolders(mailbox: string, offset: number): string;
export declare function findItems(mailbox: string, ref: FolderRef, limit: number, offset: number, conditions: string[]): string;
export declare function getItems(ids: string[], mode: 'message' | 'flags' | 'subject'): string;
