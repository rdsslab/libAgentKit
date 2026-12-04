.PHONY: check test install

check: test

test:
	npm test

install:
	npm install --no-audit --no-fund
