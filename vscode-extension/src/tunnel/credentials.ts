export interface SecretStore { get(key: string): Promise<string | undefined>; store(key: string, value: string): Promise<void>; delete(key: string): Promise<void>; }
export class TunnelCredentials {
  public constructor(private readonly secrets: SecretStore) {}
  public saveNgrokToken(token: string): Promise<void> { return this.save('mcp-io.tunnel.ngrok.authtoken', token); }
  public getNgrokToken(): Promise<string | undefined> { return this.secrets.get('mcp-io.tunnel.ngrok.authtoken'); }
  public removeNgrokToken(): Promise<void> { return this.secrets.delete('mcp-io.tunnel.ngrok.authtoken'); }
  public saveCloudflareApiToken(token: string): Promise<void> { return this.save('mcp-io.tunnel.cloudflare.api-token', token); }
  public getCloudflareApiToken(): Promise<string | undefined> { return this.secrets.get('mcp-io.tunnel.cloudflare.api-token'); }
  public removeCloudflareApiToken(): Promise<void> { return this.secrets.delete('mcp-io.tunnel.cloudflare.api-token'); }
  public saveCloudflareTunnelToken(token: string): Promise<void> { return this.save('mcp-io.tunnel.cloudflare.tunnel-token', token); }
  public getCloudflareTunnelToken(): Promise<string | undefined> { return this.secrets.get('mcp-io.tunnel.cloudflare.tunnel-token'); }
  public removeCloudflareTunnelToken(): Promise<void> { return this.secrets.delete('mcp-io.tunnel.cloudflare.tunnel-token'); }
  private async save(key: string, value: string): Promise<void> { const normalized = value.trim(); if (!normalized || /[\r\n\0]/.test(normalized)) throw new Error('Credential must be a non-empty single-line value.'); await this.secrets.store(key, normalized); }
}
