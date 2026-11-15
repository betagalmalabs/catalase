"""Test-suite-wide setup.

The suite drives the app through Starlette's TestClient, which sends no
backend token -- disable the token check (see backend_auth.py) for these
in-process tests. tests/test_backend_auth.py re-enables it to test the
check itself.
"""
import os

os.environ["CATALASE_BACKEND_AUTH_DISABLED"] = "1"
