export interface SecretStore { get(key: string): Promise<string | undefined>; store(key: string, value: string): Promise<void>; delete(key: string): Promise<void>; }
export class TunnelCredentials {
  public constructor(private readonly secrets: SecretStore) {}
  public saveNgrokToken(token: string): Promise<void> { return this.save('mcp-io.tunnel.ngrok.authtoken', token); }
  public getNgrokToken(): Promise<string | undefined> { return this.secrets.get('mcp-io.tunnel.ngrok.authtoken'); }
  public removeNgrokToken(): Promise<void> { return this.secrets.delete('mcp-io.tunnel.ngrok.authtoken'); }
  private async save(key: string, value: string): Promise<void> { const normalized = value.trim(); if (!normalized || /[\r\n\0]/.test(normalized)) throw new Error('Credential must be a non-empty single-line value.'); await this.secrets.store(key, normalized); }
}
