.PHONY: all web pages server server-linux win test clean

BIN_DIR := bin

all: web server server-linux win

web:
	cd web && npm install && npm run build

pages: web
	rm -rf dist-pages
	cp -R server/webdist dist-pages

server: web
	mkdir -p $(BIN_DIR)
	cd server && go build -ldflags="-s -w" -o ../$(BIN_DIR)/cursorcast-server .

server-linux: web
	mkdir -p $(BIN_DIR)
	cd server && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -ldflags="-s -w" -o ../$(BIN_DIR)/cursorcast-server-linux-amd64 .

win:
	mkdir -p $(BIN_DIR)
	dotnet build client-win/CursorCast.csproj -c Release
	cp client-win/bin/Release/net48/CursorCast.exe $(BIN_DIR)/CursorCast.exe

test: web
	cd web && npm test
	cd server && go test -race ./...
	dotnet run --project client-win/tests/CursorCast.CryptoTests.csproj

clean:
	rm -rf $(BIN_DIR) dist-pages server/webdist client-win/bin client-win/obj client-win/tests/bin client-win/tests/obj
