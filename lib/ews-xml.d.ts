/**
 * Just enough XML for EWS SOAP: a parsed tree addressed by local names, and
 * escaping for the requests. htmlparser2 in XML mode decodes the five XML
 * entities and numeric references, and never resolves a DTD or an external
 * entity.
 */
export interface XmlElement {
    type: string;
    name: string;
    attribs: Record<string, string>;
    children: XmlNode[];
}
type XmlNode = {
    type: string;
    name?: string;
    attribs?: Record<string, string>;
    children?: XmlNode[];
    data?: string;
};
export declare const SOAP_NS = "http://schemas.xmlsoap.org/soap/envelope/";
export declare const TYPES_NS = "http://schemas.microsoft.com/exchange/services/2006/types";
export declare const MESSAGES_NS = "http://schemas.microsoft.com/exchange/services/2006/messages";
export declare function localName(name: string): string;
export declare function parseXml(xml: string): XmlElement;
/** Element children, optionally only those with one local name. */
export declare function children(node: XmlElement | undefined, name?: string): XmlElement[];
export declare function child(node: XmlElement | undefined, name: string): XmlElement | undefined;
/** Follow a chain of local names. */
export declare function path(node: XmlElement | undefined, ...names: string[]): XmlElement | undefined;
export declare function text(node: XmlElement | undefined): string;
export declare function attr(node: XmlElement | undefined, name: string): string | undefined;
/** Escape text or an attribute value, dropping characters XML 1.0 cannot carry. */
export declare function esc(value: string): string;
/** Exchange 2013 SP1 is the oldest schema with every field this client uses (item:Flag, SuppressReadReceipts). */
export declare const REQUEST_SERVER_VERSION = "Exchange2013_SP1";
export declare function soapEnvelope(body: string): string;
export declare class EwsResponseError extends Error {
    readonly code: string;
    /** How long Exchange asked clients to wait (ErrorServerBusy), when it said. */
    readonly backOffMs?: number;
    constructor(message: string, code: string, backOffMs?: number);
}
/** The SOAP fault of a 500 response, when the body is one. */
export declare function soapFault(root: XmlElement): {
    code: string;
    message: string;
    backOffMs?: number;
} | undefined;
/** Milliseconds Exchange asked to wait, when any part of this response says the server is busy. */
export declare function serverBusy(root: XmlElement): number | undefined;
/**
 * The response messages of one operation (`FindItem` → every
 * `FindItemResponseMessage`), in request order.
 */
export declare function responseMessages(root: XmlElement, operation: string): XmlElement[];
export declare function responseError(message: XmlElement): EwsResponseError | undefined;
/** The single response message of an operation, or its error. */
export declare function singleResponse(root: XmlElement, operation: string): XmlElement;
export {};
