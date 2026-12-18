"""Shared HTTP route helpers for `pb-tokei annotate`."""

from __future__ import annotations

from collections.abc import Callable, Coroutine
from typing import Any

from fastapi import Request, Response
from fastapi.routing import APIRoute


class NoStoreRoute(APIRoute):
    """Route class that marks every response `Cache-Control: no-store`."""

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handle_request = super().get_route_handler()

        async def handle_no_store(request: Request) -> Response:
            response = await handle_request(request)
            response.headers["Cache-Control"] = "no-store"
            return response

        return handle_no_store
