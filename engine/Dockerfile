FROM python:3.12-slim
WORKDIR /app
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY blackbox_engine ./blackbox_engine
COPY checks ./checks

USER nobody
CMD ["uvicorn", "blackbox_engine.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
