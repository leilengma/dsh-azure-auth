# Azure Auth

Shared Azure sign-in for DeepSeek Harness. One plugin owns the Azure CLI connection of a Harness profile and hands short-lived Entra tokens to other plugins.

## Language

**Azure connection**:
The single, profile-wide decision to let Harness use a selected Azure CLI and the account signed in to it. Only the **Azure Account** page lets the user make or end it; the plugin can also detect that the CLI is no longer signed in.
_Avoid_: Login, account (alone), link

**Consumer**:
A Harness plugin that reads tokens and the tenant inventory through the Auth service, without owning any sign-in UI. Microsoft Foundry Bridge is the first one.
_Avoid_: Client, dependent plugin

**Auth service**:
The `azureAuth` service a Consumer injects. It is the only way a Consumer reaches Azure credentials.
_Avoid_: Auth provider, token service

**Session**:
One verified period of use of the Azure connection with the same CLI path and signed-in account. Consumers receive an opaque id and an abort signal. A replacement gets a new id even if the same account reconnects.
_Avoid_: CLI profile, login session

**Resource**:
One of the fixed Azure audiences a Consumer may request a token for, such as Azure Resource Manager or Cognitive Services. The plugin release defines the list.
_Avoid_: Audience, scope (alone)

**Disconnect**:
Ending the Azure connection for every Consumer while leaving the user signed in to Azure CLI.
_Avoid_: Sign out, logout
