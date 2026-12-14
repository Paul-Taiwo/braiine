up:
	docker compose up -d

down:
	docker compose down

migrate-up:
	pnpm migration:up

migrate-down:
	pnpm migration:down

check:
	pnpm validate
