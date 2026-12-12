# Using another ACP agent

pagepolish talks the Agent Client Protocol (ACP) over stdio. An ACP agent that
edits files with its own tools can replace Vibe: install it in a derived
image and point `[agent].command` at it.

Gemini CLI as an example (it speaks ACP with `gemini --acp`):

```Dockerfile
FROM ghcr.io/deltadrai/pagepolish:v0.2.0
USER root
RUN npm install --global @google/gemini-cli@0.73.0
```

Do not change the user or the entrypoint afterwards. The entrypoint has to
start as root.

```toml
[agent]
command = ["gemini", "--acp"]
env     = ["GEMINI_API_KEY"]
```

Put `GEMINI_API_KEY` in the env file, build the image
(`docker build -t my-pagepolish .`) and run that image. Keep the reviewer on
Vibe, as described below, or it becomes Gemini on its own defaults.

Claude Code works the same way through its ACP adapter: install
`@agentclientprotocol/claude-agent-acp` (command `claude-agent-acp`, key
`ANTHROPIC_API_KEY`).

These two setups were checked against the agents' docs and `--help` output
(the commands, the package names, the ACP flag). They have not been run end to
end through pagepolish. Each agent needs its own approval configuration, see
below: pagepolish can only decide the requests an agent sends it.

Two things to check for any agent:

- **Its own config must ask permission for every tool.** pagepolish decides
  each request, but only for tools that ask. Set the agent to ask for reads,
  edits and everything else, and to refuse paths outside its working
  directory. The agent runs as the user `pagepolish-agent` with the home
  `/data/work/agent-home`. The reference image does this for Vibe in
  `agents/vibe/config.toml`, which you can use as a model. An agent that
  does not ask still runs inside the user and copy fences of the
  [Security model](security.md).
- **The reviewer.** `[review] command` defaults to the `[agent]` command, so
  with the Gemini example above the reviewer would be Gemini too, running on
  Gemini's own defaults, which pagepolish does not configure. When the editor
  is another agent, keep the reviewer on Vibe and list its key as well:

  ```toml
  [agent]
  command = ["gemini", "--acp"]
  env     = ["GEMINI_API_KEY", "MISTRAL_API_KEY"]

  [review]
  command = ["vibe-acp"]
  ```

  There is one `env` list, `[agent].env`, and it serves both agents: the
  reviewer gets exactly those variables, besides the ones every agent gets
  (`PATH`, proxy variables and so on). Without `MISTRAL_API_KEY` in it, the
  Vibe reviewer cannot start and every folder edit is refused. Both agents
  then see each other's key, so use keys meant for this.

  The reviewer's fresh home is seeded from
  `PAGEPOLISH_REVIEW_HOME_TEMPLATE`. The server copies exactly one file from
  it, `config.toml`, to `.vibe/config.toml` in the reviewer's home, and the
  reviewer does not start if the file is missing. The template is therefore
  Vibe's configuration only. It cannot configure another agent. A reviewer
  that is not Vibe runs on that agent's own defaults and the permission policy
  of pagepolish, which refuses every tool request it sends.
