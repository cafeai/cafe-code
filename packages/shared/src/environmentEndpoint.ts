export const CAFE_CODE_ENVIRONMENT_ENDPOINT_PATH = "/.well-known/cafe-code/environment";

export const ENVIRONMENT_ENDPOINT_PATHS = [CAFE_CODE_ENVIRONMENT_ENDPOINT_PATH] as const;

/**
 * Public PEM download for HTTPS enrollment, including through the HTTP
 * bootstrap page. Cafe-managed listeners publish their CA certificate here.
 */
export const CAFE_CODE_HTTPS_CERTIFICATE_PATH = "/.well-known/cafe-code/certificate.crt";
export const CAFE_HTTPS_SERVER_SUBJECT = "CN=Cafe Code Local HTTPS";
export const CAFE_HTTPS_CA_SUBJECT = "CN=Cafe Code HTTPS CA";
