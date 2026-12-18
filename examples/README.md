# Examples

This folder contains examples in how to use and interact with Auto-Drive backend. Though it's posible to interact directly with the API REST it's recommended to use `@autonomys/auto-drive` npm package.

For using any of these examples, you'd need to have launched auto-drive backend. Read more about this in the root README of this repo.

`examples` and `examples/simple-page` are separate Yarn projects, outside the repository's workspaces, and keep no lock file. Before the first `yarn install` in either folder, run `touch yarn.lock` there, otherwise Yarn treats the folder as part of the root project and stops.
