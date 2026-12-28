# ProPresenter 7 protobuf schema

ProPresenter's `.pro` format, recovered from the application binary: the `.proto` files were extracted with [`protodump`](https://github.com/arkadiyt/protodump), and each `.ts` module next to them was generated from them with [`ts-proto`](https://github.com/stephenh/ts-proto). Do not edit the `.ts` files by hand; regenerate them instead.

The application is ESM, but these modules import each other without file extensions, which only CommonJS allows. [`package.json`](package.json) therefore marks this folder as CommonJS. The compiler copies it into its output, where Node.js needs it just as much.

[ProPresenter format](../docs/propresenter-format.md) explains how the converter uses these types, how to decode a `.pro` file, and how to regenerate this folder after a ProPresenter update.
