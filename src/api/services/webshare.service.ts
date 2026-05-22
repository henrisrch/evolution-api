import { ProxyDto } from '@api/dto/proxy.dto';
import { Logger } from '@config/logger.config';
import { ConfigService } from '@config/env.config';
import axios from 'axios';

interface WebshareProxy {
  id: string;
  username: string;
  password: string;
  proxy_address: string;
  port: number;
  valid: boolean;
  country_code: string;
  city_name: string;
}

interface WebshareListResponse {
  count: number;
  next: string | null;
  previous: string | null;
  results: WebshareProxy[];
}

const WEBSHARE_API_BASE = 'https://proxy.webshare.io/api/v2';
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

export class WebshareService {
  private readonly logger = new Logger('WebshareService');
  private cachedProxies: WebshareProxy[] = [];
  private cacheExpiresAt = 0;
  private roundRobinIndex = 0;

  constructor(private readonly configService: ConfigService) {}

  private get apiToken(): string | undefined {
    return this.configService.get<{ WEBSHARE_API_TOKEN?: string }>('PROXY')?.WEBSHARE_API_TOKEN;
  }

  public get isEnabled(): boolean {
    const config = this.configService.get<{ WEBSHARE_AUTO_ASSIGN?: boolean; WEBSHARE_API_TOKEN?: string }>('PROXY');
    return !!(config?.WEBSHARE_AUTO_ASSIGN && config?.WEBSHARE_API_TOKEN);
  }

  /**
   * Fetches all valid proxies from Webshare API (paginated).
   * Results are cached for CACHE_TTL_MS milliseconds.
   */
  public async fetchProxies(): Promise<WebshareProxy[]> {
    if (this.cachedProxies.length > 0 && Date.now() < this.cacheExpiresAt) {
      return this.cachedProxies;
    }

    const token = this.apiToken;
    if (!token) {
      this.logger.warn('PROXY_WEBSHARE_API_TOKEN not configured');
      return [];
    }

    const proxies: WebshareProxy[] = [];
    let url: string | null = `${WEBSHARE_API_BASE}/proxy/list/?mode=direct&page=1&page_size=100`;

    try {
      while (url) {
        const response = await axios.get<WebshareListResponse>(url, {
          headers: { Authorization: `Token ${token}` },
          timeout: 10_000,
        });

        const valid = response.data.results.filter((p) => p.valid);
        proxies.push(...valid);
        url = response.data.next;
      }

      this.cachedProxies = proxies;
      this.cacheExpiresAt = Date.now() + CACHE_TTL_MS;
      this.logger.info(`Webshare: cached ${proxies.length} valid proxies`);
    } catch (error) {
      if (axios.isAxiosError(error)) {
        this.logger.error(`Webshare fetch error: ${error.message}`);
      } else {
        this.logger.error(`Webshare fetch unexpected error: ${error}`);
      }
    }

    return proxies;
  }

  /**
   * Returns the next proxy using round-robin selection.
   * Returns null if no proxies are available.
   */
  public async getNextProxy(): Promise<ProxyDto | null> {
    const proxies = await this.fetchProxies();

    if (proxies.length === 0) {
      this.logger.warn('Webshare: no valid proxies available for auto-assign');
      return null;
    }

    const proxy = proxies[this.roundRobinIndex % proxies.length];
    this.roundRobinIndex = (this.roundRobinIndex + 1) % proxies.length;

    this.logger.info(
      `Webshare: auto-assigning proxy ${proxy.proxy_address}:${proxy.port} (${proxy.city_name}, ${proxy.country_code})`,
    );

    return {
      enabled: true,
      host: proxy.proxy_address,
      port: String(proxy.port),
      protocol: 'http',
      username: proxy.username,
      password: proxy.password,
    };
  }

  /**
   * Invalidates the local proxy cache, forcing a fresh fetch on next call.
   */
  public invalidateCache(): void {
    this.cachedProxies = [];
    this.cacheExpiresAt = 0;
  }
}
