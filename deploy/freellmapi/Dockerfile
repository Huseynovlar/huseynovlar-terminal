FROM python:3.12-slim

WORKDIR /app
RUN pip install --no-cache-dir fastapi==0.115.6 uvicorn==0.34.0 httpx==0.28.1

COPY server.py /app/server.py

EXPOSE 3001
USER nobody
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "3001"]
