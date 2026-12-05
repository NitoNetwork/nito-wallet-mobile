# Using Nito Wallet

## Back up before receiving funds

Create a 24-word BIP39 recovery phrase or import an existing valid 12- or
24-word phrase. A new wallet asks you to verify selected words. Record the
words in order, offline. Never send them to support or type them into an explorer.

The optional BIP39 passphrase is separate from the recovery words and from
the app password. Every different passphrase opens a different wallet without
an error. Keep its exact spelling, spacing and case backed up separately.
No one can recover a forgotten passphrase. If you did not use one, leave it empty.

The app encrypts wallet secrets on the device. Unlock with a password or
enable device biometrics. Automatic locking can be set to 1, 5 or 15 minutes.
Recovery screens restrict screen capture and iOS app-switcher previews.

## Receive and send

**Receive** shows a QR code and address. The default is Taproot; Legacy, P2SH
and Bech32 transparent addresses are also supported. Additional addresses
belong to the same HD wallet. The wallet verifies its derived addresses before
use. This app does not expose Orchard/Bech32x private transfers.

In **Send**, scan or paste each destination and enter an amount. For multiple
recipients, **Maximum** assigns the remaining balance after fees to the selected
row only. Verify each address, amount and the total fee before confirming.
Signing happens locally. Change, if needed, goes to a reserved internal
address. Consolidation combines small spendable outputs and can require
several transactions; the review shows the combined fee.

### Network fees

- **Automatic** is the default. The wallet requests an estimate targeting six blocks through Electrum and respects the connected server’s advertised relay minimum when available. Neither the estimate nor the relay minimum guarantees confirmation.
- **Manual rate** is available in **Send** and **Settings → Network**. Enter a whole number of nitoshis per virtual byte (vB), not a total in NITO. The same setting applies to payments, Maximum and consolidation. A low rate may delay or prevent relay. Locking the wallet resets it to Automatic.
- If no estimate is available, retry or enter a manual rate. The app does not silently substitute a fixed rate. A known relay minimum still applies in manual mode. On official servers, the wallet may ask the other official server for an estimate; a custom server is never replaced with an official one for this purpose.
- The review shows both the rate and the actual fee. If the rate or transaction changes before signing, review again. Rates above 10,000 nitoshis/vB and total fees above 0.1 NITO per operation are blocked, including consolidation batches.

## After sending

Track the broadcast, mempool detection and confirmation from the send window.
A signed transaction saved before a lock or restart can be rediscovered and
rebroadcast without creating a second payment. An eligible unconfirmed
transaction can be replaced to attempt cancellation; that operation has its
own replacement-fee rules and does not guarantee cancellation.

**History** shows received, sent and internal movements. You can resynchronize
history or export it as TSV. Under **Settings → Network**, you can replace the
official Electrum servers with a custom secure WebSocket (`wss://`) endpoint.
A server can observe wallet queries; choose one you trust. See the [privacy
policy](../PRIVACY.md) for details.
