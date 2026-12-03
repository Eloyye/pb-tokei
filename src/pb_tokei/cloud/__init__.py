"""The `cloud` Compute Backend's network boundary (ADR 0019).

The only module besides `pb_tokei.footage` allowed to touch the network. It uploads Play Segment
clips to private object storage and, later, talks to the GPU platform.
"""
