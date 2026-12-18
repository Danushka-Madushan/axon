import * as vscode from 'vscode';
import type { SecretStore } from './credentials.js';
export class VscodeSecretStore implements SecretStore {
  public constructor(private readonly storage: vscode.SecretStorage) {}
  public async get(key: string): Promise<string | undefined> { return this.storage.get(key); }
  public async store(key: string, value: string): Promise<void> { await this.storage.store(key, value); }
  public async delete(key: string): Promise<void> { await this.storage.delete(key); }
}
