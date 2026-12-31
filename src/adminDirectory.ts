export interface TdAccount {
  tdId: string;
  name: string;
  email: string;
  passwordSalt: string;
  passwordHash: string;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface TdSession {
  token: string;
  tdId: string;
  createdAt: number;
  expiresAt: number;
}

export interface TdPublicProfile {
  tdId: string;
  name: string;
  email: string;
  active: boolean;
  createdAt: number;
}

interface Env {
  ADMIN_KEY: string;
}

const DEFAULT_SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14; // 14 dagen

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function randomHex(byteLength = 32): string {
  const arr = new Uint8Array(byteLength);
  crypto.getRandomValues(arr);
  return toHex(arr);
}

const TEMP_PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";

function generateTemporaryPassword(groups = 4, groupLength = 4): string {
  const total = groups * groupLength;
  const alphabetLen = TEMP_PASSWORD_ALPHABET.length;
  const maxValid = 256 - (256 % alphabetLen);
  const chars: string[] = [];

  while (chars.length < total) {
    const buf = new Uint8Array(total - chars.length + 8);
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && chars.length < total; i++) {
      if (buf[i] < maxValid) {
        chars.push(TEMP_PASSWORD_ALPHABET[buf[i] % alphabetLen]);
      }
    }
  }

  const parts: string[] = [];
  for (let i = 0; i < total; i += groupLength) {
    parts.push(chars.slice(i, i + groupLength).join(""));
  }
  return parts.join("-");
}

async function hashPassword(password: string, saltHex: string): Promise<string> {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: fromHex(saltHex),
      iterations: 100_000,
      hash: "SHA-256",
    },
    keyMaterial,
    256
  );
  return toHex(new Uint8Array(bits));
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function toPublicProfile(account: TdAccount): TdPublicProfile {
  return {
    tdId: account.tdId,
    name: account.name,
    email: account.email,
    active: account.active,
    createdAt: account.createdAt,
  };
}

export class AdminDirectoryObject {
  private state: DurableObjectState;
  private env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  private isSuperAdmin(request: Request): boolean {
    const key = request.headers.get("X-Admin-Key") ?? "";
    return Boolean(this.env.ADMIN_KEY) && timingSafeEqualHex(key, this.env.ADMIN_KEY);
  }

  private async getAccounts(): Promise<Record<string, TdAccount>> {
    return (await this.state.storage.get<Record<string, TdAccount>>("accounts")) ?? {};
  }

  private async saveAccounts(accounts: Record<string, TdAccount>): Promise<void> {
    await this.state.storage.put("accounts", accounts);
  }

  private async getSessions(): Promise<Record<string, TdSession>> {
    return (await this.state.storage.get<Record<string, TdSession>>("sessions")) ?? {};
  }

  private async saveSessions(sessions: Record<string, TdSession>): Promise<void> {
    await this.state.storage.put("sessions", sessions);
  }

  private async revokeSessionsForTd(tdId: string): Promise<number> {
    const sessions = await this.getSessions();
    let revoked = 0;
    for (const [tok, sess] of Object.entries(sessions)) {
      if (sess.tdId === tdId) {
        delete sessions[tok];
        revoked++;
      }
    }
    if (revoked > 0) {
      await this.saveSessions(sessions);
    }
    return revoked;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // ---------------------------------------------------------
    // 1. SUPERADMIN: TD aanmaken (alleen via X-Admin-Key)
    // ---------------------------------------------------------
    if (url.pathname === "/superadmin/tds" && request.method === "POST") {
      if (!this.isSuperAdmin(request)) {
        return new Response("Unauthorized", { status: 401 });
      }
      const body = (await request.json().catch(() => ({}))) as {
        tdId?: string;
        name?: string;
        email?: string;
        password?: string;
      };

      const tdId = (body.tdId ?? "").trim().toLowerCase();
      const name = (body.name ?? "").trim();
      const email = (body.email ?? "").trim().toLowerCase();
      const password = body.password ?? "";

      if (!tdId || !email || password.length < 8) {
        return Response.json(
          { error: "tdId, email en password (min. 8 tekens) zijn verplicht." },
          { status: 400 }
        );
      }

      const accounts = await this.getAccounts();
      const existing = accounts[tdId];
      const salt = randomHex(16);
      const hash = await hashPassword(password, salt);
      const now = Date.now();

      accounts[tdId] = {
        tdId,
        name: name || existing?.name || tdId,
        email,
        passwordSalt: salt,
        passwordHash: hash,
        active: true,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      await this.saveAccounts(accounts);

      const sessionsRevoked = existing ? await this.revokeSessionsForTd(tdId) : 0;

      return Response.json(
        {
          ok: true,
          updated: Boolean(existing),
          sessionsRevoked,
          td: toPublicProfile(accounts[tdId]),
        },
        { status: 201 }
      );
    }

    // ---------------------------------------------------------
    // 2. SUPERADMIN: Wachtwoord resetten (genereert eenmalig of accepteert optioneel { password })
    // ---------------------------------------------------------
    const resetMatch = url.pathname.match(/^\/superadmin\/tds\/([^/]+)\/reset-password$/);
    if (resetMatch && request.method === "POST") {
      if (!this.isSuperAdmin(request)) {
        return new Response("Unauthorized", { status: 401 });
      }
      const tdId = decodeURIComponent(resetMatch[1]).trim().toLowerCase();
      const accounts = await this.getAccounts();
      const account = accounts[tdId];
      if (!account) {
        return Response.json({ error: "TD-account niet gevonden" }, { status: 404 });
      }

      const body = (await request.json().catch(() => ({}))) as { password?: unknown };
      let nextPassword: string;
      if (body.password !== undefined) {
        if (typeof body.password !== "string" || body.password.length < 8) {
          return Response.json(
            { error: "password moet een string van minimaal 8 tekens zijn." },
            { status: 400 }
          );
        }
        nextPassword = body.password;
      } else {
        nextPassword = generateTemporaryPassword();
      }

      const salt = randomHex(16);
      const hash = await hashPassword(nextPassword, salt);

      account.passwordSalt = salt;
      account.passwordHash = hash;
      account.updatedAt = Date.now();
      await this.saveAccounts(accounts);

      const sessionsRevoked = await this.revokeSessionsForTd(tdId);

      return Response.json(
        {
          ok: true,
          tdId: account.tdId,
          password: nextPassword,
          td: toPublicProfile(account),
          temporaryPassword: nextPassword,
          sessionsRevoked,
        },
        {
          headers: {
            "Cache-Control": "no-store",
          },
        }
      );
    }

    // ---------------------------------------------------------
    // 3. SUPERADMIN: TD verwijderen / lijst van alle TD's
    // ---------------------------------------------------------
    const deleteMatch = url.pathname.match(/^\/superadmin\/tds\/([^/]+)$/);
    if (deleteMatch && request.method === "DELETE") {
      if (!this.isSuperAdmin(request)) {
        return new Response("Niet geautoriseerd", { status: 401 });
      }
      const tdId = decodeURIComponent(deleteMatch[1]).trim().toLowerCase();
      const accounts = await this.getAccounts();
      if (!accounts[tdId]) {
        return new Response("TD-account niet gevonden", { status: 404 });
      }
      delete accounts[tdId];
      await this.saveAccounts(accounts);

      const sessionsRevoked = await this.revokeSessionsForTd(tdId);

      return Response.json({ ok: true, deletedTdId: tdId, sessionsRevoked });
    }

    if (url.pathname === "/superadmin/tds" && request.method === "GET") {
      if (!this.isSuperAdmin(request)) {
        return new Response("Unauthorized", { status: 401 });
      }
      const accounts = await this.getAccounts();
      return Response.json({
        tds: Object.values(accounts).map(toPublicProfile),
      });
    }

    // ---------------------------------------------------------
    // 3. SUPERADMIN: TD blokkeren + sessies intrekken
    // ---------------------------------------------------------
    const disableMatch = url.pathname.match(/^\/superadmin\/tds\/([^/]+)\/disable$/);
    if (disableMatch && request.method === "POST") {
      if (!this.isSuperAdmin(request)) {
        return new Response("Unauthorized", { status: 401 });
      }
      const tdId = decodeURIComponent(disableMatch[1]).toLowerCase();
      const accounts = await this.getAccounts();
      if (!accounts[tdId]) {
        return new Response("TD niet gevonden", { status: 404 });
      }
      accounts[tdId].active = false;
      accounts[tdId].updatedAt = Date.now();
      await this.saveAccounts(accounts);

      await this.revokeSessionsForTd(tdId);

      return Response.json({ ok: true, td: toPublicProfile(accounts[tdId]) });
    }

    // ---------------------------------------------------------
    // 4. TD LOGIN (publiek)
    // ---------------------------------------------------------
    if (url.pathname === "/td/login" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        email?: string;
        tdId?: string;
        password?: string;
      };
      const identifier = (body.email ?? body.tdId ?? "").trim().toLowerCase();
      const password = body.password ?? "";
      if (!identifier || !password) {
        return new Response("Ongeldige inloggegevens", { status: 400 });
      }

      const accounts = await this.getAccounts();
      const account =
        accounts[identifier] ??
        Object.values(accounts).find((a) => a.email === identifier);

      if (!account || !account.active) {
        return new Response("Ongeldige inloggegevens", { status: 401 });
      }

      const computedHash = await hashPassword(password, account.passwordSalt);
      if (!timingSafeEqualHex(computedHash, account.passwordHash)) {
        return new Response("Ongeldige inloggegevens", { status: 401 });
      }

      const token = `td_${randomHex(32)}`;
      const now = Date.now();
      const sessions = await this.getSessions();
      sessions[token] = {
        token,
        tdId: account.tdId,
        createdAt: now,
        expiresAt: now + DEFAULT_SESSION_TTL_MS,
      };
      await this.saveSessions(sessions);

      return Response.json({
        ok: true,
        tdToken: token,
        expiresAt: sessions[token].expiresAt,
        td: toPublicProfile(account),
      });
    }

    // ---------------------------------------------------------
    // 5. TD LOGOUT (met Bearer token)
    // ---------------------------------------------------------
    if (url.pathname === "/td/logout" && request.method === "POST") {
      const authHeader = request.headers.get("Authorization") ?? "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (token) {
        const sessions = await this.getSessions();
        if (sessions[token]) {
          delete sessions[token];
          await this.saveSessions(sessions);
        }
      }
      return Response.json({ ok: true });
    }

    // ---------------------------------------------------------
    // 6. INTERNE TOKEN-VERIFICATIE (voor Worker/index.ts)
    // ---------------------------------------------------------
    if (url.pathname === "/internal/verify" && request.method === "POST") {
      const { token } = (await request.json().catch(() => ({}))) as { token?: string };
      if (!token) return Response.json({ valid: false }, { status: 401 });

      const sessions = await this.getSessions();
      const sess = sessions[token];
      if (!sess || sess.expiresAt < Date.now()) {
        if (sess) {
          delete sessions[token];
          await this.saveSessions(sessions);
        }
        return Response.json({ valid: false }, { status: 401 });
      }

      const accounts = await this.getAccounts();
      const account = accounts[sess.tdId];
      if (!account || !account.active) {
        return Response.json({ valid: false }, { status: 401 });
      }

      return Response.json({
        valid: true,
        td: toPublicProfile(account),
      });
    }

    return new Response("Not found", { status: 404 });
  }
}
