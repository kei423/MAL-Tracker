import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

// Both src/ and dist/ resolve this to the same repository-local state file.
const currentAccountFile = new URL("../.mal-tracker/current-account.json", import.meta.url);

export async function saveCurrentAccount(account: { userId: string; malUserId: number },
    destination = currentAccountFile) {
    const filename = fileURLToPath(destination);
    await mkdir(dirname(filename), { recursive: true });
    const temporary = filename + "." + randomUUID() + ".tmp";
    await writeFile(temporary, JSON.stringify({ version: 1, userId: String(account.userId),
        malUserId: String(account.malUserId) }) + "\n", { mode: 0o600 });
    await rename(temporary, filename);
}
