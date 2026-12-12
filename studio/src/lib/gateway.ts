// The gateway gives a project one address, with the same paths as Supabase:
// /auth/v1, /rest/v1 and /storage/v1. It is the only service with a public route.
import { ProjectError } from "@/lib/errors";

const CLOUDFLARE = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
  "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
  "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
];

/** The header a reverse proxy puts the visitor's address in. */
function clientIpHeader(): string {
  const name = process.env.LITEBASE_CLIENT_IP_HEADER?.trim() || "X-Real-IP";
  if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(name)) {
    throw new Error("LITEBASE_CLIENT_IP_HEADER must be the name of a request header");
  }
  return `$http_${name.toLowerCase().replace(/-/g, "_")}`;
}

interface Upstreams {
  readonly auth: string;
  readonly rest: string;
  readonly storage: string | null;
}

export function gatewayConfig(upstreams: Upstreams): string {
  const paths = ["auth", "rest", ...(upstreams.storage ? ["storage"] : [])].join("|");
  return `worker_processes 2;
events { worker_connections 1024; }
http {
  server_tokens off;
  client_max_body_size 50m;
  proxy_http_version 1.1;
  proxy_read_timeout 120s;
  proxy_buffer_size 32k;
  proxy_buffers 8 32k;
  large_client_header_buffers 4 32k;
  # Looks names up again, so replacing a service does not need a gateway restart.
  resolver 127.0.0.11 valid=10s ipv6=off;
  # Without the query string: keys and tokens in it are never logged.
  map $request_uri $path { ~^(?<only_path>[^?]*) $only_path; }
  log_format plain '$client_addr $request_method $path $status $request_time';
  access_log /dev/stdout plain;

  # The visitor's address, for rate limits. CF-Connecting-IP is only believed
  # when the request really came from Cloudflare.
  map ${clientIpHeader()} $proxy_addr { '' $remote_addr; default ${clientIpHeader()}; }
  geo $proxy_addr $via_cloudflare { default 0; ${CLOUDFLARE.map((range) => `${range} 1;`).join(" ")} }
  map "$via_cloudflare$http_cf_connecting_ip" $client_addr { ~^1.+ $http_cf_connecting_ip; default $proxy_addr; }

  # supabase-js always sends the key in apikey, but not always in Authorization.
  map $http_apikey $key_header { '' ''; default "Bearer $http_apikey"; }
  map $http_authorization $send_auth { '' $key_header; default $http_authorization; }
  map $http_access_control_request_headers $cors_headers {
    '' 'authorization,apikey,content-type,x-client-info,x-supabase-api-version,prefer,range,x-upsert,accept-profile,content-profile';
    default $http_access_control_request_headers;
  }
  map $request_uri $upstream {
    ~^/auth/ ${upstreams.auth};${upstreams.storage ? `\n    ~^/storage/ ${upstreams.storage};` : ""}
    default ${upstreams.rest};
  }
  map $request_uri $prefix { ~^/auth/ /auth/v1; ~^/storage/ /storage/v1; default /rest/v1; }

  server {
    listen 8000;
    default_type application/json;
    location = /health { access_log off; return 200 '{"status":"ok"}'; }
    location / { return 404 '{"message":"not found"}'; }
    location ~ ^/(${paths})/v1(/.*)?$ {
      if ($request_method = OPTIONS) { return 204; }
      proxy_hide_header Access-Control-Allow-Origin;
      proxy_hide_header Access-Control-Allow-Credentials;
      proxy_hide_header Access-Control-Allow-Methods;
      proxy_hide_header Access-Control-Allow-Headers;
      proxy_hide_header Access-Control-Expose-Headers;
      add_header Access-Control-Allow-Origin * always;
      add_header Access-Control-Allow-Methods 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS' always;
      add_header Access-Control-Allow-Headers $cors_headers always;
      add_header Access-Control-Expose-Headers 'content-range,content-location,x-total-count,x-supabase-api-version' always;
      add_header Access-Control-Max-Age 3600 always;
      proxy_set_header Host $http_host;
      proxy_set_header Authorization $send_auth;
      proxy_set_header X-Client-Address $client_addr;
      proxy_set_header X-Forwarded-For $client_addr;
      proxy_set_header X-Forwarded-Host $http_host;
      proxy_set_header X-Forwarded-Proto $forwarded_proto;
      proxy_set_header X-Forwarded-Prefix $prefix;
      proxy_request_buffering off;
      rewrite ^/(?:${paths})/v1/?(.*)$ /$1 break;
      proxy_pass http://$upstream;
    }
  }
  map $http_x_forwarded_proto $forwarded_proto { https https; default $scheme; }
}
`;
}

/** Only an origin: the paths after it belong to the services. */
export function checkPublicUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash ||
      !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(url.hostname)) {
    throw new ProjectError("The public address must look like https://db.example.com", 400);
  }
  return url.origin;
}

interface ProxySettings {
  readonly network: string;
  readonly certResolver: string;
  readonly http: string;
  readonly https: string;
}

/** Traefik, the reverse proxy Coolify uses. Without a network, nothing is made public. */
export function proxySettings(): ProxySettings | null {
  const network = process.env.LITEBASE_PROXY_NETWORK?.trim();
  if (!network) return null;
  const settings = {
    network,
    certResolver: process.env.LITEBASE_PROXY_CERT_RESOLVER?.trim() || "letsencrypt",
    http: process.env.LITEBASE_PROXY_HTTP_ENTRYPOINT?.trim() || "http",
    https: process.env.LITEBASE_PROXY_HTTPS_ENTRYPOINT?.trim() || "https",
  };
  for (const value of Object.values(settings)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value)) throw new Error("A LITEBASE_PROXY_ setting is not valid");
  }
  return settings;
}

/** Routes the public address to this gateway, and http to https. */
export function proxyLabels(project: string, publicUrl: string, proxy: ProxySettings): Record<string, string> {
  // Project names have no "_", so "a" and "a-http" cannot mix.
  const id = `litebase-${project}`;
  const { host, hostname, port } = new URL(checkPublicUrl(publicUrl));
  if (port) throw new ProjectError(`The public address cannot have a port: ${host}`, 400);
  const router = `traefik.http.routers.${id}`;
  return {
    "traefik.enable": "true",
    "traefik.docker.network": proxy.network,
    [`${router}_http.rule`]: `Host(\`${hostname}\`)`,
    [`${router}_http.entrypoints`]: proxy.http,
    [`${router}_http.middlewares`]: `${id}_https`,
    [`traefik.http.middlewares.${id}_https.redirectscheme.scheme`]: "https",
    [`${router}.rule`]: `Host(\`${hostname}\`)`,
    [`${router}.entrypoints`]: proxy.https,
    [`${router}.tls`]: "true",
    [`${router}.tls.certresolver`]: proxy.certResolver,
    [`traefik.http.services.${id}.loadbalancer.server.port`]: "8000",
  };
}
