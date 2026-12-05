/**
 * NTLMv2 for HTTP authentication against Exchange Server (MS-NLMP).
 *
 * Only the client side of the three-message handshake is implemented, without
 * signing or sealing: HTTP authenticates the connection and TLS protects it.
 * Exchange 2019 CU14 and Exchange SE enable Extended Protection by default, so
 * the AUTHENTICATE message carries the TLS channel binding and a MIC.
 */
export declare class NtlmError extends Error {
}
/** Flags this client offers. No KEY_EXCH: RC4 is unavailable in OpenSSL 3, and HTTP needs no session key. */
export declare const CLIENT_FLAGS: number;
/**
 * MD4 (RFC 1320). The NT hash needs it, and OpenSSL 3 only ships it in the
 * legacy provider, which a plugin cannot enable inside the host process.
 */
export declare function md4(input: Buffer): Buffer;
/** NTOWFv2: the NTLMv2 response key for one user and domain. */
export declare function ntowfv2(password: string, user: string, domain: string): Buffer;
/**
 * Split an Exchange login into NTLM user and domain. `CORP\zhang` names the
 * domain; a UPN (`zhang@corp.example`) or a bare name leaves it empty, and
 * the domain controller resolves it.
 */
export declare function splitNtlmLogin(login: string): {
    user: string;
    domain: string;
};
/** The NEGOTIATE message. Domain and workstation are left out; the AUTHENTICATE message names them. */
export declare function negotiateMessage(): Buffer;
export interface AvPair {
    id: number;
    value: Buffer;
}
export interface NtlmChallenge {
    /** The CHALLENGE message as received; the MIC covers these exact bytes. */
    raw: Buffer;
    flags: number;
    serverChallenge: Buffer;
    pairs: AvPair[];
}
export declare function parseChallengeMessage(raw: Buffer): NtlmChallenge;
/** Windows FILETIME: 100 ns intervals since 1601-01-01, little-endian. */
export declare function fileTime(date: Date): Buffer;
/**
 * The hash RFC 5929 assigns to a certificate: the one in its signature
 * algorithm, except that MD5 and SHA-1 (and anything unknown) become SHA-256.
 */
export declare function certificateBindingHash(der: Buffer): 'sha224' | 'sha256' | 'sha384' | 'sha512';
/**
 * MsvAvChannelBindings for TLS: MD5 over a gss_channel_bindings_struct with
 * empty addresses and `tls-server-end-point:` + certificate hash as the
 * application data (RFC 5929, RFC 4121 section 4.1.1.2).
 */
export declare function tlsChannelBinding(certificateDer: Buffer): Buffer;
/** NTLMv2 response over the exact target information the client sends (MS-NLMP 3.3.2). */
export declare function ntlmv2Response(key: Buffer, serverChallenge: Buffer, clientChallenge: Buffer, time: Buffer, targetInfo: Buffer): {
    nt: Buffer;
    proof: Buffer;
    sessionKey: Buffer;
};
export declare function lmv2Response(key: Buffer, serverChallenge: Buffer, clientChallenge: Buffer): Buffer;
export interface NtlmCredentials {
    user: string;
    domain: string;
    password: string;
    workstation?: string;
}
export interface AuthenticateOptions {
    /** 16-byte channel binding hash; absent over plain HTTP. */
    channelBinding?: Buffer;
    /** Service principal, e.g. HTTP/mail.corp.example. */
    targetName?: string;
    /** Test hooks. */
    clientChallenge?: Buffer;
    now?: Date;
}
/** The AUTHENTICATE message with an NTLMv2 response. */
export declare function authenticateMessage(negotiate: Buffer, challenge: NtlmChallenge, credentials: NtlmCredentials, options?: AuthenticateOptions): Buffer;
