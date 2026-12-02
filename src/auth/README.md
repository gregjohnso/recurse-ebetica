# Provider credentials

Settings saves provider API keys in Recurse’s Pi credential store. The auth worker locks the credential file before changing it. Settings returns connection status, not key values.

Gemini requires a Google AI Studio API key. Its storage entry is separate from any custom endpoint named `google`. Built-in Gemini does not use environment keys. Saving or removing its key refreshes model availability without changing configured model selections.
