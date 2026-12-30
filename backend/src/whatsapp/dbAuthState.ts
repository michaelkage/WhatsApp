import {
  BufferJSON, initAuthCreds, proto, type AuthenticationState, type SignalDataTypeMap, type SignalDataSet
} from "@whiskeysockets/baileys";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import { baileysAuth } from "../db/schema.js";
const serialize = (value: unknown): string => JSON.stringify(value, BufferJSON.replacer);
const deserialize = <T>(value: string): T => JSON.parse(value, BufferJSON.reviver) as T;

/** Baileys credentials and Signal keys are persisted in Neon; no local auth files are used. */
export async function useNeonAuthState(): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const [credsRow] = await db.select().from(baileysAuth).where(eq(baileysAuth.id, "creds")).limit(1);
  const creds = credsRow ? deserialize<AuthenticationState["creds"]>(credsRow.data) : initAuthCreds();
  const keys: AuthenticationState["keys"] = {
    async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
      if (!ids.length) return {} as { [id: string]: SignalDataTypeMap[T] };
      const prefix = `key:${type}:`;
      const rows = await db.select().from(baileysAuth).where(inArray(baileysAuth.id, ids.map((id) => prefix + id)));
      const result: Record<string, SignalDataTypeMap[T]> = {};
      for (const row of rows) {
        const raw = deserialize<unknown>(row.data);
        const value = type === "app-state-sync-key"
          ? proto.Message.AppStateSyncKeyData.fromObject(raw as object)
          : raw;
        result[row.id.slice(prefix.length)] = value as SignalDataTypeMap[T];
      }
      return result;
    },
    async set(data: SignalDataSet) {
      const writes: Array<{ id: string; data: string }> = [];
      const deletes: string[] = [];
      for (const [type, entries] of Object.entries(data)) {
        for (const [id, value] of Object.entries(entries ?? {})) {
          const key = `key:${type}:${id}`;
          if (value == null) deletes.push(key);
          else writes.push({ id: key, data: serialize(value) });
        }
      }
      await db.transaction(async (tx) => {
        for (const item of writes) await tx.insert(baileysAuth).values(item).onConflictDoUpdate({
          target: baileysAuth.id, set: { data: item.data, updatedAt: new Date() }
        });
        if (deletes.length) await tx.delete(baileysAuth).where(inArray(baileysAuth.id, deletes));
      });
    }
  };
  return {
    state: { creds, keys },
    saveCreds: async () => {
      const data = serialize(creds);
      await db.insert(baileysAuth).values({ id: "creds", data }).onConflictDoUpdate({
        target: baileysAuth.id, set: { data, updatedAt: new Date() }
      });
    }
  };
}
