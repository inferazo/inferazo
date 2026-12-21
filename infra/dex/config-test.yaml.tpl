# Local OIDC provider for the integration tests (Dex, Apache-2.0; test stack only). The mock connector signs in as
# "Kilgore Trout" <kilgore@kilgore.trout> with groups ["authors"] without asking anything, so the sign-in round trip
# runs without a browser. The issuer is the address the test machine reaches it at (IT_DEX_PORT, default 55556);
# the Dex image renders this file with gomplate because its name ends in .tpl.
issuer: http://127.0.0.1:{{ getenv "IT_DEX_PORT" }}/dex
storage:
  type: memory
web:
  http: 0.0.0.0:5556
oauth2:
  skipApprovalScreen: true
  responseTypes: ["code"]
connectors:
  - type: mockCallback
    id: mock
    name: Mock
enablePasswordDB: false
staticClients:
  - id: inferazo-test
    name: Inferazo test
    secret: inferazo-test-secret-not-real
    redirectURIs:
      - http://127.0.0.1:{{ getenv "IT_SAAS_PORT" }}/api/auth/sso/callback
      - http://127.0.0.1:{{ getenv "IT_ONPREM_PORT" }}/api/auth/sso/callback
      - http://127.0.0.1:{{ getenv "IT_ONPREM_CONN_PORT" }}/api/auth/sso/callback
      - http://127.0.0.1:{{ getenv "IT_SAAS_TRIAL_PORT" }}/api/auth/sso/callback
