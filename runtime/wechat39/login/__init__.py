"""Independent QR login for WeChat 3.9.12.51.

The wire codec follows the captured 3.9 getcdndns frame (Pack envelope) and the
HybridECDH construction recovered from the 7.0.16 client reference.  Transport
is MMTLS short link, as used by the real 3.9 client for pre-login CGIs.
"""
