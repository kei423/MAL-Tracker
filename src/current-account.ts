import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

// Both src/ and dist/ resolve this to the same repository-local state file.
const currentAccountFile = new URL("../.mal-tracker/current-account.json", import.meta.url);

export async function readCurrentAccount(source = currentAccountFile): Promise<{ userId: string; malUserId: string }> {
    let account;
    try { account = JSON.parse(await readFile(source, "utf8")); }
    catch { throw new Error("No valid current account. Run npm run mal:connect successfully first."); }
    if (account?.version !== 1 || typeof account.userId !== "string" || !/^[1-9]\d*$/.test(account.userId) ||
        !Number.isSafeInteger(Number(account.userId)) || typeof account.malUserId !== "string" || !/^[1-9]\d*$/.test(account.malUserId)) {
        throw new Error("Invalid current account. Run npm run mal:connect again.");
    }
    return { userId: account.userId, malUserId: account.malUserId };
}

export async function saveCurrentAccount(account: { userId: string; malUserId: number },
    destination = currentAccountFile) {
    const filename = fileURLToPath(destination);
    await mkdir(dirname(filename), { recursive: true });
    const temporary = filename + "." + randomUUID() + ".tmp";
    await writeFile(temporary, JSON.stringify({ version: 1, userId: String(account.userId),
        malUserId: String(account.malUserId) }) + "\n", { mode: 0o600 });
    await rename(temporary, filename);
}
