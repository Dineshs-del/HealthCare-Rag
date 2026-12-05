import hmac
import secrets
from pathlib import Path

from fastapi import APIRouter, Form, Request
from fastapi.responses import RedirectResponse
from fastapi.templating import Jinja2Templates

from app.database.database import get_connection
from app.services.auth_service import authenticate_user

router = APIRouter()
templates = Jinja2Templates(
    directory=Path(__file__).resolve().parents[1] / "templates"
)


def create_csrf_token(request):
    token = request.session.get("csrf_token")
    if not token:
        token = secrets.token_urlsafe(32)
        request.session["csrf_token"] = token
    return token


def get_current_user(request):
    user_id = request.session.get("user_id")
    if not user_id:
        return None

    connection = get_connection()
    try:
        user = connection.execute(
            """
            SELECT
                u.user_id,
                u.full_name,
                u.email,
                u.role,
                u.hospital_id,
                u.is_active,
                h.hospital_name
            FROM users AS u
            LEFT JOIN hospitals AS h
                ON h.hospital_id = u.hospital_id
            WHERE u.user_id = ?
            """,
            (user_id,)
        ).fetchone()

        if not user or user["is_active"] != 1:
            request.session.clear()
            return None

        return dict(user)
    finally:
        connection.close()


@router.get("/login")
async def login_page(request: Request):
    if get_current_user(request):
        return RedirectResponse("/dashboard", status_code=303)

    return templates.TemplateResponse(
        request=request,
        name="login.html",
        context={
            "csrf_token": create_csrf_token(request),
            "error": None
        }
    )


@router.post("/login")
async def login(
    request: Request,
    email: str = Form(...),
    password: str = Form(...),
    csrf_token: str = Form(...)
):
    expected_token = request.session.get("csrf_token", "")

    if not expected_token or not hmac.compare_digest(
        expected_token, csrf_token
    ):
        request.session.clear()
        return templates.TemplateResponse(
            request=request,
            name="login.html",
            context={
                "csrf_token": create_csrf_token(request),
                "error": "Your session expired. Please try again."
            },
            status_code=403
        )

    user = authenticate_user(email, password)

    if not user:
        return templates.TemplateResponse(
            request=request,
            name="login.html",
            context={
                "csrf_token": create_csrf_token(request),
                "error": "Invalid email or password, or account inactive."
            },
            status_code=401
        )

    request.session.clear()
    request.session["user_id"] = user["user_id"]
    request.session["csrf_token"] = secrets.token_urlsafe(32)

    return RedirectResponse("/dashboard", status_code=303)


@router.get("/dashboard")
async def dashboard(request: Request):
    user = get_current_user(request)

    if not user:
        return RedirectResponse("/login", status_code=303)

    role_descriptions = {
        "admin": "Manage hospital users and oversee hospital records.",
        "doctor": "Access patient records only when authorized by consent.",
        "patient": "Manage consent and review your authorized health records."
    }

    return templates.TemplateResponse(
        request=request,
        name="dashboard.html",
        context={
            "user": user,
            "description": role_descriptions.get(
                user["role"], "Welcome to the healthcare platform."
            ),
            "csrf_token": create_csrf_token(request)
        }
    )


@router.post("/logout")
async def logout(
    request: Request,
    csrf_token: str = Form(...)
):
    expected_token = request.session.get("csrf_token", "")

    if not expected_token or not hmac.compare_digest(
        expected_token, csrf_token
    ):
        return RedirectResponse("/dashboard", status_code=303)

    request.session.clear()
    return RedirectResponse("/login", status_code=303)
