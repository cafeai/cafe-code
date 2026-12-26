# AstreaAI public contract fixture

`../axiomAcpContractFixture.ts` is an independent initialization response from
AstreaAI CLI 0.2.4, reviewed against axiom-desktop `54bcd139` on 2026-12-25. Runtime
UUIDs are synthetic. It includes no account state, credentials, history, prompts,
inference or service traffic.

The ordinary AstreaAI adapter peer uses this fixture independently of Cafe's
requested capabilities. Default negotiation tests admit this response for both
supported frontends, exercise desktopChat v1–2 and desktopMcp v1–3, and reject
missing, obsolete and unknown required contracts. Cafe requests saved chats
and the v2 MCP subset. The peer's
MCP, command and terminal-response scenarios separately qualify those behaviors.

When updating AstreaAI compatibility:

1. Review native `FeatureVersions::all`, `ExtensionState::negotiate` and
   `sessions::initialize` in the owning axiom-desktop source. Read each changed
   feature's DTOs, handlers and generated v0.2 JSON Schema; a product version or
   a higher feature number alone does not establish compatibility.
2. Run the explicit native protocol qualification with the selected binary and
   isolated storage roots, nonproduction service origins and disabled Keychain
   UI. Initialization must create no conversation or inference request. Record
   the exact binary/product/source provenance and compare its public metadata.
3. Update the public fixture and supported-version policy independently. Update
   the relevant MCP/command/failure fixtures and refusal cases for changed wire
   behavior. Missing security evidence or unknown required versions stay denied.
4. Run the ordinary AstreaAI test files and the opt-in native qualification in the
   coordinator's normal validation phase. Update the provider guide and AstreaAI
   architecture instructions with the reviewed versions and limitations.

Default tests do not launch an installed provider, depend on a neighboring
checkout, read a Keychain or access real credentials. They establish compatibility
with the reviewed public snapshot, not with every future native build. The
opt-in `AxiomAcpCliProbe.e2e.test.ts` checks the actual selected native binary.
