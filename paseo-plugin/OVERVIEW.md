Find an earlier reply or tool result without scrolling back through your Paseo chat. Session navigation puts a list of messages and tool runs next to the chat. Choose an item and open **Preview** to read it.

## Open your first preview

After installing, allow the plugin in Paseo if prompted. Open an existing chat, then choose **+ → Session navigation** in the right-hand **Explorer**. Expand a tool group if needed, select an item, then open **Preview** at the bottom if it is closed. For example, select an earlier test run and look under **Output** to see why it failed.

Previewing does not change the chat and does not require an adapter. Text previews have a size limit; long output may be cut off. On desktop and web, you can also jump to some items in the chat. Older items may not be reachable; use **Preview** if the jump does not work.

## Keep the original when you hide a long result

With the optional Oh My Pi or Hermes adapter installed, both you and the agent can shorten eligible tool outputs while keeping originals in chat history. Installing either adapter adds the `manage_context` tool (alongside `hide_context`, `summarize_context`, `list_context_items`, and `unhide_context`), plus `/manage-context` in Oh My Pi and `/nav` in Hermes.

Use **Hide** (deterministic rules) or **Summarize** (session model) from Paseo or through `manage_context` to reduce what goes into the next model request. **Preview** shows both the shorter text sent to the model and the preserved original. Choose **Unhide** (or `unhide_context`) to restore the original without running the tool again. Hide does not erase sensitive data. See the [OMP and Hermes setup guide](https://github.com/pureliture/session-navigation#installation) to set up an adapter.

## Requirements and data

The daemon needs Paseo 0.15.3 or later and Node.js 22.13 or later. Before installing, go to Paseo **Settings**, select **Plugins** under **Host**, and choose **Turn on plugins** from the **⋯** menu on the Plugins page. No separate CLI, Python runtime or API key is needed for Preview. See the [installation guide](https://github.com/pureliture/session-navigation#paseo-plugin) for help with setup.

Session navigation reads local session history and stores originals, shortened text and hide state in a local database. It does not sync that data between hosts. Turning on **Hermes** under **Agent Integration** in Session navigation settings also edits `~/.hermes/config.yaml` and each Hermes profile's `config.yaml`. If you choose **Summarize**, the adapter may send the selected original to the model provider configured for that session.
