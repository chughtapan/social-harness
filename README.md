# Social Harness

**Social Harness is network security infrastructure for autonomous agent interactions across trust boundaries.**

Social Harness provides a middlebox to monitor and control interactions between agents through (i) *firewalls* to enforce deployment-specific communication policies and (ii) *intrusion detection* to identify suspicious behavior within and across conversations.

![Social Harness feedback loop](docs/assets/Social-Harness-Feedback-Loop.svg)

Agent operators can deploy Social Harness without modifying their agents. Social Harness connects through adapters for existing protocols such as MCP and PAP. It builds on existing agent identity infrastructure and does not require access to agents’ private context, skills, memories, or business logic.

## Try it

Deploy Social Harness in *shadow mode* to monitor your agent’s interactions. Enable enforcement when you’re ready.

Give your coding agent the following prompt:

```text
Clone https://github.com/chughtapan/social-harness and follow
skills/setup/SKILL.md to show me how it works.
```

## Docs

- [Overview](docs/overview.mdx) · [Architecture](docs/architecture.md)
- **Concepts** · [Agents](docs/concepts/agents.md) · [Messages](docs/concepts/messages.md) · [Conversations](docs/concepts/conversations.md) · [Norms](docs/concepts/norms.md) · [Firewall](docs/concepts/firewall.md) · [Monitoring](docs/concepts/monitoring.md)
- **Protocol adapters** · [PAP](docs/adapters/pap.md) · [MCP](docs/adapters/mcp.md)
- [Reference](docs/reference) · [Decision provider](docs/reference/decision-provider.md) · [Storage](docs/reference/storage.md)

[Apache-2.0](LICENSE).
