<img src="docs/banner.svg" width="100%" alt="Quick Transfer: on the same network, hand it over and it's there">

# Quick Transfer

[简体中文](README.md) | English

[![Version](https://img.shields.io/github/v/release/eavekit/eavekit-plugin-transfer?label=Version)](https://github.com/eavekit/eavekit-plugin-transfer/releases/latest)
[![Tests](https://img.shields.io/github/actions/workflow/status/eavekit/eavekit-plugin-transfer/check.yml?event=pull_request&label=Tests)](https://github.com/eavekit/eavekit-plugin-transfer/actions/workflows/check.yml)
[![Framework](https://img.shields.io/badge/dynamic/regex?url=https%3A%2F%2Fraw.githubusercontent.com%2Feavekit%2Feavekit-plugin-transfer%2Fmain%2Fpyproject.toml&search=eavekit%3E%3D%28%5B0-9.%5D%2B%29&replace=%E2%89%A5%20$1&label=Framework&color=blue)](https://github.com/eavekit/eavekit/releases)
[![Python](https://img.shields.io/python/required-version-toml?tomlFilePath=https%3A%2F%2Fraw.githubusercontent.com%2Feavekit%2Feavekit-plugin-transfer%2Fmain%2Fpyproject.toml&label=Python)](https://www.python.org/downloads/)
[![License](https://img.shields.io/github/license/eavekit/eavekit-plugin-transfer?label=License)](LICENSE)

Send files and text between devices. All you need is a browser.

## What it does

- Sends files and text directly between browsers. The server only sets up the connection.
- When a direct connection isn't possible, it falls back to a node relay and then to the server. Interrupted transfers resume on their own.
- Uses no database and has no tables.
- Available in Simplified Chinese and English.

`examples/site.py` and `examples/site.html` are an example you can run as it is. How to run it is described at the top of the files.

## Install and turn on

Requires protocol 0.1 and framework 0.1.32. It needs no database and no extra packages.

```python
kit = Kit(Site(), [TransferPlugin()])
app.include_router(kit.router(), prefix="/api")
kit.start()     # call kit.stop() on shutdown, and long polls return right away
```

All arguments of `TransferPlugin` are optional:

| Argument | What it's for |
|---|---|
| `perms` | The permissions needed to use Quick Transfer. Without it, anyone signed in can |
| `name_of` | The user name shown in the device list. Without it, numbers such as “User 1” are shown |
| `relay_dir` | Where relayed files are kept. Without it, the site's `data_dir` is used |
| `take_upload` | Connects to your site's chunked upload |
| `relay_nodes` | The nodes that can relay right now. Leave it out if you have none |
| `device_taken` | The error to raise when a device ID is in use by another account |

There's no separate switch to stop using it. Remove the plugin from the list and restart. To turn off only the relays, set `transfer_relay_mb` to 0 and turn off `transfer_node_relay`. Then only direct connections between browsers are used.

### Show the page

On a site with Plugin Manager, install it from the admin panel and it's ready to use. To add it yourself:

```js
import transfer from 'eavekit-transfer-web/page.js'
```

Put `transfer(host)` in the `plugins` of `createKit`. When someone sends files, the menu item's `badge()` is the number waiting to be accepted.

“Receive files” can go in the notice bar, in the sidebar or on the home page. Choose the place in your site. If your site sets up its own connection, create a `store` with `createStore` and pass it in with `transfer(host, { store })`.

The built-in page needs only `host.api` for direct connections. To relay through the server, the site also provides `host.transfer` with `put` and `download`. It can also hold the other fields of `configureTransfer` described below.

### Write your own page

The logic is in the `eavekit-transfer-web` package, which needs Vue 3.5 and `eavekit-web`. Provide your site's request functions first, then start it. Your page reads `tx`:

```js
import { configureTransfer, sendFiles, startTransfer, tx } from 'eavekit-transfer-web'

configureTransfer({ userId, get, post, poll, download, beacon, put, errorKind })
startTransfer()
```

What each function has to do is described at the top of `index.js`. The ones you'll use most:

| Name | What it's for |
|---|---|
| `tx.peers`, `refreshPeers()` | The devices you can send to. The list doesn't refresh on its own, so call this when the page opens and every few seconds after that |
| `sendFiles(device, files)`, `sendText(device, text)` | Send files and text |
| `tx.incoming`, `accept`, `reject` | Invitations waiting for an answer. They need to be able to pop up on every page of your site |
| `tx.items` | Transfers, with progress, speed, method and the reason for any error |
| `openResult`, `saveResult`, `resultFile` | Open, save and read the files received |

`errorKind` has to return `gone` when the back end returns 409. That's how the plugin knows to register again after the server restarts. Without it, people have to refresh the page after a restart.

A site that gathers its plugins with `createKit` uses `transferPlugin()` from `eavekit-transfer-web/plugin.js` in the list. That file is small, and the rest can be loaded when it's needed.

You can also skip this front end and call the routes under `/transfer` directly. Each route's parameters and results are on your site's API documentation page, which FastAPI generates. For direct connections, the two browsers agree on how to split and confirm the data. If your own page has to exchange files with the built-in logic, follow `send.js` and `receive.js`.

### Deployment requirements

- **Only a single process is supported.** Online devices are kept in memory, so with several processes, devices may not see each other.
- The read timeout of your reverse proxy must be longer than 30 seconds, or long polls keep getting cut off.
- `kit.polls` includes the long poll. If your site logs calls, you can sample or skip the successful ones, but keep the errors. Don't treat them as slow requests either.
- `kit.large_bodies` includes relay uploads. Sites that limit the size of request bodies need to allow them. The plugin enforces the limit.
- To relay through nodes, they must support upload and download addresses that start with `/t/`, and signatures. The front end recognizes your own nodes by the `app` that `/ping` returns, `eavekit-node` by default. If yours differs, pass `nodeApp` to `configureTransfer`.

### Not yet tested

- Node relays and real phones haven't been tested again since this became a separate package.
- Some wireless networks don't let devices connect to each other. A direct connection isn't possible there and a relay is used instead. This hasn't been tried on such a network.

## Dependencies

No other plugin is required. The site's `Host` provides:

| Function | Requirement |
|---|---|
| `short_user(*perms)` | The user it returns has an integer `id`. Everything else is passed to `name_of` as it is. Each long poll lasts 25 seconds, so the database connection must be released after checking the sign-in. If it isn't provided, `user` is used |
| `client_ip(request)` | The browser's public IP address, used to tell who is on the same local network. Behind a reverse proxy, return the real forwarded address, or all devices seem to be on one network |
| `data_dir(plugin)` | Needed when `relay_dir` isn't passed in. Belongs to the `storage` capability |

## Settings

| Key | Name | Default | Description |
|---|---|---|---|
| `transfer_relay_mb` | Server relay limit | 50 | The largest single file relayed through the server, in MB. 0 turns the server relay off |
| `transfer_node_relay` | Node relay | On | If a direct connection fails, try a node first |
| `transfer_ice_servers` | STUN servers | Empty | Extra STUN servers, separated by commas. Not needed within the same local network |

## Permissions

It has none of its own. The site chooses them with the `perms` argument. Without it, anyone signed in can use Quick Transfer.

## API

| Route | Who can call it | What it does |
|---|---|---|
| `POST /transfer/hello` | Anyone signed in | Registers the device. Called when the page opens and when the device is renamed. Returns this device's details and the transfer configuration |
| `GET /transfer/peers` | Anyone signed in | Lists the devices on the same local network, and those on other networks too if `all` is true |
| `GET /transfer/poll` | Anyone signed in | Receives messages by long poll: invitations, answers, connection details and relay notices |
| `POST /transfer/bye` | Anyone signed in | Called when the page closes. Removes the device from the others' lists right away |
| `POST /transfer/invite` | Anyone signed in | Asks the other side to accept. Can carry a resume ID to continue an earlier transfer |
| `POST /transfer/signal` | Anyone signed in | Passes a message to the other side of the same transfer |
| `PUT /transfer/relay/{tid}/{index}` | Anyone signed in | The sender uploads one file to relay through the server |
| `POST /transfer/relay/{tid}/{index}/staged` | Anyone signed in | The same, for a file already uploaded through the site's chunked upload |
| `GET /transfer/relay/{tid}/{index}` | Anyone signed in | The receiver downloads the relayed file, which is then deleted |
| `POST /transfer/node-links` | Anyone signed in | Gets an upload link for each node when the sender needs a node relay |
| `GET /transfer/stats` | Anyone signed in | Returns the number of devices online and statistics since the last start |

## Tables

None. Online devices and the state of transfers are kept in memory. After a restart, browsers register again and carry on.

Files relayed through the server are kept in `relay_dir` for a while and deleted as soon as they're downloaded, so there's no need to back them up. Received files and the transfer list stay in each browser.

## Disable and remove

- **Disable**: transfers going through the server are interrupted. Finished files are in each person's browser and aren't affected. There are no tables to deal with.
- **Remove**: delete the folder set by `relay_dir` or `data_dir`. It holds only relayed files that haven't been downloaded. Each person clears the list in their own browser.

## Upgrade notes

For what changed in each version, how to upgrade and whether you can roll back, see [CHANGELOG.md](CHANGELOG.md) (Chinese).

## Development

```bash
pip install vendor/*.whl
pip install --find-links vendor -e '.[dev]'
pytest && (cd web && node --test)
```

[Testing](https://github.com/eavekit/eavekit/blob/main/docs/en/test-a-plugin.md) · [Releasing](https://github.com/eavekit/eavekit/blob/main/docs/release.md) (Chinese)

## License

[Apache-2.0](LICENSE)
