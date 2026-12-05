import os
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI, Request
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from starlette.middleware.sessions import SessionMiddleware

BASE_DIR = Path(__file__).resolve().parent
PROJECT_DIR = BASE_DIR.parent

load_dotenv(dotenv_path=PROJECT_DIR / ".env")

SESSION_SECRET = os.getenv("SESSION_SECRET", "")
if len(SESSION_SECRET) < 32:
    raise RuntimeError(
        "SESSION_SECRET must be configured in the project .env file "
        "and contain at least 32 characters."
    )

app = FastAPI(
    title="Healthcare RAG System",
    description="Permission-Aware Multi-Tenant Healthcare Platform",
    version="1.0.0"
)

app.add_middleware(
    SessionMiddleware,
    secret_key=SESSION_SECRET,
    session_cookie="healthcare_session",
    max_age=3600,
    same_site="lax",
    https_only=False
)

app.mount(
    "/static",
    StaticFiles(directory=BASE_DIR / "static"),
    name="static"
)

templates = Jinja2Templates(directory=BASE_DIR / "templates")


@app.get("/")
async def home(request: Request):
    return templates.TemplateResponse(
        request=request,
        name="index.html",
        context={}
    )


@app.get("/health")
async def health_check():
    return {
        "status": "running",
        "project": "Healthcare RAG System"
    }


from app.routes.auth_routes import router as auth_router

app.include_router(auth_router)
from app.routes.admin_routes import router as admin_router

app.include_router(admin_router)

from app.routes.doctor_routes import router as doctor_router
app.include_router(doctor_router)
