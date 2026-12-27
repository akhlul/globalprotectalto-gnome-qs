UUID := globalprotectalto-gnome-qs@cawacode.web.id
DEST := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
ZIP  := dist/$(UUID).shell-extension.zip

.PHONY: test schemas pack install uninstall

test:
	gjs -m tests/parse.test.js

schemas:
	glib-compile-schemas schemas

# `gnome-extensions pack` segfaults on this machine, so zip by hand.
pack: test schemas
	mkdir -p dist
	rm -f $(ZIP)
	zip -r $(ZIP) metadata.json extension.js prefs.js lib schemas/*.xml schemas/gschemas.compiled

install: test schemas
	mkdir -p $(DEST)/lib $(DEST)/schemas
	cp metadata.json extension.js prefs.js $(DEST)/
	cp lib/*.js $(DEST)/lib/
	cp schemas/*.xml schemas/gschemas.compiled $(DEST)/schemas/
	@echo "Installed to $(DEST)"
	@echo "On Wayland, log out and back in, then: gnome-extensions enable $(UUID)"

uninstall:
	rm -rf $(DEST)
