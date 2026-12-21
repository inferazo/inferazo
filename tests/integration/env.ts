/** Ports and URLs of the docker-compose test stack (infra/docker-compose.test.yml). IT_* env vars move
 * them, so two checkouts can run their suites at once (with COMPOSE_PROJECT_NAME set differently). */
const pg = process.env.IT_PG_PORT ?? "55433";
export const T = {
  ownerUrl: process.env.TEST_OWNER_URL ?? `postgres://inferazo:inferazo@127.0.0.1:${pg}/inferazo`,
  appUrl: (db = "inferazo") => `postgres://inferazo_app:inferazo_app@127.0.0.1:${pg}/${db}`,
  ownerUrlFor: (db: string) => `postgres://inferazo:inferazo@127.0.0.1:${pg}/${db}`,
  qdrant: process.env.TEST_QDRANT_URL ?? `http://127.0.0.1:${process.env.IT_QDRANT_PORT ?? "56333"}`,
  parser: process.env.TEST_PARSER_URL ?? `http://127.0.0.1:${process.env.IT_PARSER_PORT ?? "58090"}`,
  embedder: process.env.TEST_EMBEDDER_URL ?? `http://127.0.0.1:${process.env.IT_EMBEDDER_PORT ?? "58091"}`,
  stt: process.env.TEST_STT_URL ?? `http://127.0.0.1:${process.env.IT_STT_PORT ?? "58092"}`,
  saasPort: Number(process.env.IT_SAAS_PORT ?? 3101),
  onpremPort: Number(process.env.IT_ONPREM_PORT ?? 3102),
  smtpPort: Number(process.env.TEST_SMTP_PORT ?? process.env.IT_SMTP_PORT ?? 53025),
  imapPort: Number(process.env.TEST_IMAP_PORT ?? process.env.IT_IMAP_PORT ?? 53143),
  /** A second single-tenant install for the connector tests, so they don't take the first one's only tenant. */
  onpremConnPort: Number(process.env.IT_ONPREM_CONN_PORT ?? process.env.TEST_ONPREM_CONN_PORT ?? 3103),
  /** Inferazo Cloud as shipped: Voice and Images make media through (fake) OpenRouter. */
  mailpitSmtpPort: Number(process.env.IT_MAILPIT_SMTP_PORT ?? 51025),
  mailpitHttpPort: Number(process.env.IT_MAILPIT_HTTP_PORT ?? 58025),
  saasTrialPort: Number(process.env.IT_SAAS_TRIAL_PORT ?? 3104),
  /** Ask → Code workspace: the fake GitHub API the saas server talks to. */
  codeForgePort: Number(process.env.IT_CODE_FORGE_PORT ?? 3109),
  /** Remote access: the test's stand-in for the tunnel's status page and the remote entry (remote-access.test.ts). */
  remoteFakePort: Number(process.env.IT_REMOTE_FAKE_PORT ?? 3111),
  /** MariaDB for the Data tab's tests (root password iz-root, database shop). */
  mysqlPort: Number(process.env.IT_MYSQL_PORT ?? 53306),
  pgPort: Number(pg),
  /** OpenBao (Vault Transit API) in dev mode, root token "it-root" (encryption.test.ts). */
  vault: `http://127.0.0.1:${process.env.IT_VAULT_PORT ?? "58200"}`,
  /** Dex, the local OIDC provider for the single sign-on tests. */
  dex: `http://127.0.0.1:${process.env.IT_DEX_PORT ?? "55556"}/dex`,
};
