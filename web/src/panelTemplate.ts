/** Starter COMMANDS.md for a bot, modelled on the Arctic Academy Role Manager's command reference. */
export const PANEL_TEMPLATE = `# My Bot: Commands

Every slash command and button the bot has. Update this file whenever a command is added, removed,
renamed, or its options, permissions or behaviour change.

_Last updated: YYYY-MM-DD_

Options in \`[brackets]\` are optional. \`guild\` options autocomplete.

### Server settings: \`/config\` (Admin)

| Command | What it does |
| --- | --- |
| \`/config logchannel channel\` | Channel where every bot action is logged. |
| \`/config show\` | Show the current settings. |

### Members: \`/member\`

| Command | Who | What it does |
| --- | --- | --- |
| \`/member add name [note]\` | Officer, Admin | Add a member. |
| \`/member remove name\` | Admin | Remove a member and their role. |
| \`/member list\` | Everyone | List members, 20 per page. |

### Buttons (not slash commands)

| Button | Where | What it does |
| --- | --- | --- |
| **Join** | Join panel | Opens the application form. |
| **Leave** | Join panel | Removes your role (with confirmation). |
`;
