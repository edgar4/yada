# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: **Security → Report a vulnerability** on [github.com/edgar4/yada](https://github.com/edgar4/yada/security/advisories/new). Do not open a public issue.

Include the affected version or commit, the steps to reproduce, and the impact. Use synthetic data only; never send real conversations, personal data or API keys.

| Step                            | Target                                                      |
| ------------------------------- | ----------------------------------------------------------- |
| Acknowledgement                 | within 3 working days                                       |
| Assessment and severity         | within 10 working days                                      |
| Fix for high or critical issues | within 30 days of confirmation                              |
| Advisory and credit             | when the fix is released, unless you ask not to be credited |

These are targets for a volunteer-maintained project, not guarantees. If a target slips, you will be told why. Please allow up to 90 days before public disclosure, or less once a fix is released.

## Supported versions

| Version              | Security fixes |
| -------------------- | -------------- |
| Latest `0.x` release | yes            |
| Older `0.x` releases | no; upgrade    |

## Scope

In scope: the runtime, providers, storage, service API, browser client and widget, MCP and connectors, and the `yada` terminal agent. Examples include:

- running a write tool without an approval, or with arguments other than the approved ones;
- reading or changing another tenant's or actor's conversations, runs or approvals;
- reading stored records without the encryption key, or weaknesses in key handling;
- forging a webhook that passes signature verification;
- script injection in the widget from model output or tool results;
- terminal agent file tools reaching outside the project, or `YADA_*` variables reaching `bash`;
- MCP OAuth tokens or requests sent to endpoints the configuration does not allow.

Not vulnerabilities:

- prompt injection that changes what the model says but cannot bypass authorization or approvals;
- flaws in your application's own `authenticate`, `authorize` or tool handlers;
- commands you approved in the terminal agent; `bash` runs with your user's permissions and is not a sandbox;
- issues in model providers or MCP servers themselves.
