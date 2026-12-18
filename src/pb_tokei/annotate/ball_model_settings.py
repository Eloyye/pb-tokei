from __future__ import annotations

from collections.abc import Callable, Coroutine
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field

from pb_tokei.vision_tasks import ball


class _NoStoreRoute(APIRoute):
    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handle_request = super().get_route_handler()

        async def handle_no_store(request: Request) -> Response:
            response = await handle_request(request)
            response.headers["Cache-Control"] = "no-store"
            return response

        return handle_no_store


class BallModelOptionOut(BaseModel):
    id: str
    threshold: float
    default: bool


class BallModelOut(BaseModel):
    active: str
    default: str
    warning: str | None
    models: list[BallModelOptionOut]


class BallModelIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    model: str = Field(min_length=1)


class BallModelErrorOut(BaseModel):
    detail: str


router = APIRouter(
    prefix="/api/ball-model",
    route_class=_NoStoreRoute,
    responses={500: {"model": BallModelErrorOut}},
)


@router.get("", operation_id="getBallModel")
def get_ball_model() -> BallModelOut:
    try:
        resolved = ball.resolve_ball_model()
    except OSError as exc:
        raise HTTPException(
            status_code=500, detail=f"Could not read the ball model choice: {exc}"
        ) from None
    return BallModelOut(
        active=resolved.model,
        default=ball.DEFAULT_BALL_MODEL_ID,
        warning=resolved.warning,
        models=[
            BallModelOptionOut(
                id=model_id,
                threshold=weights.threshold,
                default=model_id == ball.DEFAULT_BALL_MODEL_ID,
            )
            for model_id, weights in sorted(ball.BALL_WEIGHTS.items())
        ],
    )


@router.put(
    "",
    operation_id="saveBallModel",
    responses={422: {"model": BallModelErrorOut}},
)
def save_ball_model(body: BallModelIn) -> BallModelOut:
    try:
        ball.use_ball_model(body.model)
    except ball.UnknownBallModelError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    except OSError as exc:
        raise HTTPException(
            status_code=500, detail=f"Could not save the ball model choice: {exc}"
        ) from None
    return get_ball_model()
