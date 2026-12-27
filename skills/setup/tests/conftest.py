"""Use the standalone setup examples as the owner would import them."""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parents[1] / "references"))


@pytest.fixture
def anyio_backend():
    return "asyncio"
