#!/bin/sh
# Standalone rgd-git diagnostic for Linux and macOS — safe to run even when
# rgd-git itself is not on PATH, which is exactly the situation it diagnoses.
# Read-only except for one harmless `version` invocation.
#
#   curl -fsSL https://raw.githubusercontent.com/CannibalToast/RGD-Git/main/doctor.sh | sh
#
# or, from a checkout: sh doctor.sh

install_line='curl -fsSL https://raw.githubusercontent.com/CannibalToast/RGD-Git/main/install.sh | sh'
data_home=${XDG_DATA_HOME:-$HOME/.local/share}
node_dir=$data_home/rgd-git
node_js=$node_dir/rgd-git.js
bin_dir=$HOME/.local/bin
exe=$bin_dir/rgd-git

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
	green=$(printf '\033[32m')
	red=$(printf '\033[31m')
	yellow=$(printf '\033[33m')
	reset=$(printf '\033[0m')
else
	green= red= yellow= reset=
fi

first_fail=
check() {
	# check <step> <ok> <yes> <no> <fix>
	if [ "$2" = 1 ]; then
		printf '%sYES%s  %s: %s\n' "$green" "$reset" "$1" "$3"
	else
		printf '%sNO%s   %s: %s\n' "$red" "$reset" "$1" "$4"
		[ -n "$5" ] && printf '  %s-> %s%s\n' "$yellow" "$5" "$reset"
		[ -z "$first_fail" ] && first_fail=$1
	fi
}

info() {
	printf 'info  %s\n' "$1"
}

printf '%s--- rgd-git doctor ---%s\n' "$reset" "$reset"

# 1. git — the installer requires it and the whole point is git integration.
if command -v git >/dev/null 2>&1; then
	git_ok=1
else
	git_ok=0
fi
check 'git on PATH' "$git_ok" 'found' 'not found' \
	'install Git from https://git-scm.com then re-run the installer'

# 2. Which install flavor is present: Node.js source or standalone executable.
flavor=
if [ -s "$node_js" ]; then
	flavor=node
elif [ -s "$exe" ]; then
	flavor=exe
fi

if [ -n "$flavor" ]; then
	dir_ok=1
	if [ "$flavor" = node ]; then dir_detail=$node_dir; else dir_detail=$bin_dir; fi
else
	dir_ok=0
	dir_detail="neither $node_dir nor $exe exists"
fi
check 'install dir exists' "$dir_ok" "$dir_detail" "$dir_detail" \
	"re-run the installer: $install_line"

# 3. Payload sanity: a Node install needs rgd-git.js and package.json; the
# standalone executable must be runnable and not a truncated download.
payload_ok=0
case $flavor in
node)
	payload_detail="Node.js source install ($node_js)"
	if [ -s "$node_dir/package.json" ]; then
		payload_ok=1
	else
		payload_detail="rgd-git.js found but package.json is missing — broken install"
	fi
	;;
exe)
	size=$(wc -c <"$exe" 2>/dev/null | tr -d '[:space:]')
	case $size in '' | *[!0-9]*) size=0 ;; esac
	if [ ! -x "$exe" ]; then
		payload_detail="standalone executable is not executable — chmod +x or reinstall"
	elif [ "$size" -le 10485760 ]; then
		payload_detail="standalone executable, $size bytes — truncated download"
	else
		payload_ok=1
		payload_detail="standalone executable, $((size / 1048576)) MB"
	fi
	;;
*)
	payload_detail='neither rgd-git.js nor rgd-git inside — broken install'
	;;
esac
check 'payload present' "$payload_ok" "$payload_detail" "$payload_detail" \
	"delete the install and re-run: $install_line"

# 4. Command resolution. The Windows installer writes a shim; install.sh only
# installs the standalone executable into ~/.local/bin, so a Node install is
# expected to run through `node <dir>/rgd-git.js` instead.
if command -v rgd-git >/dev/null 2>&1; then
	resolves=1
else
	resolves=0
fi
if [ "$flavor" = exe ]; then
	check 'rgd-git command resolves' "$resolves" 'found' 'not found' \
		"add $bin_dir to PATH (in your shell profile) and open a new terminal, or re-run the installer"
elif [ "$flavor" = node ]; then
	if [ "$resolves" = 1 ]; then
		check 'rgd-git command resolves' 1 'found' '' ''
	else
		info "no rgd-git command — this Node install runs as: node \"$node_js\""
	fi
else
	check 'rgd-git command resolves' 0 '' 'not found' \
		'fix the install steps above, then open a new terminal'
fi

# 5. This session's PATH. For the standalone build the binary's directory must
# be on PATH; a Node install only needs node itself.
if [ "$flavor" = exe ]; then
	case ":$PATH:" in
	*":$bin_dir:"*) path_ok=1 ;;
	*) path_ok=0 ;;
	esac
	check 'this shell sees ~/.local/bin' "$path_ok" 'present' 'not in this session' \
		'nothing is broken — add ~/.local/bin to PATH in your shell profile, then open a brand-new terminal'
fi

if [ "$flavor" = node ]; then
	if command -v node >/dev/null 2>&1; then
		node_ok=1
	else
		node_ok=0
	fi
	check 'node on PATH (install needs it)' "$node_ok" 'found' 'not found' \
		'install Node.js from https://nodejs.org, or delete the install dir and re-run the installer to fetch the standalone executable'
fi

# 6. End-to-end execution through the best path available.
run_cmd=
case $flavor in
node) run_cmd="node \"$node_js\"" ;;
exe) run_cmd="\"$exe\"" ;;
esac
[ "$resolves" = 1 ] && run_cmd='rgd-git'

pkg_version=
if [ "$flavor" = node ] && [ -s "$node_dir/package.json" ]; then
	pkg_version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$node_dir/package.json" | head -n 1)
fi

version=
status=
if [ "$resolves" = 1 ]; then
	version=$(rgd-git version 2>&1)
	status=$?
elif [ "$flavor" = exe ]; then
	version=$("$exe" version 2>&1)
	status=$?
elif [ "$flavor" = node ]; then
	version=$(node "$node_js" version 2>&1)
	status=$?
fi
version_line=$(printf '%s\n' "$version" | head -n 1)
exec_fix='fix the failing steps above first; if they all pass, re-run the installer'
if [ "$status" = 0 ] && printf '%s' "$version_line" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
	exec_ok=1
	exec_detail="version $version_line"
else
	exec_ok=0
	if [ -n "$status" ] && [ "$status" != 0 ] && printf '%s' "$version_line" | grep -q '^rgd-git '; then
		# Pre-0.1.3 installs have no `version` command and answer with usage.
		if [ -n "$pkg_version" ]; then
			exec_detail="installed version $pkg_version has no 'version' command — re-run the installer to update"
		else
			exec_detail="installed version is older than 0.1.3 (no 'version' command) — re-run the installer to update"
		fi
		exec_fix="re-run: $install_line"
	elif [ -n "$status" ] && [ "$status" != 0 ]; then
		exec_detail="did not run (exit $status)"
		[ -n "$version_line" ] && exec_detail="$exec_detail: $version_line"
	elif [ -n "$status" ]; then
		exec_detail="ran but printed no version${version_line:+: $version_line}"
	else
		exec_detail='did not run — nothing to execute'
	fi
fi
check 'rgd-git executes' "$exec_ok" "$exec_detail" "$exec_detail" "$exec_fix"

# 7. The git-side filter chain — PATH-independent, but useless if missing.
if [ "$git_ok" = 1 ]; then
	missing=
	for key in filter.rgd.clean filter.rgd.smudge filter.rgd.process filter.rgd.required diff.rgd.textconv; do
		if ! git config --global --get "$key" >/dev/null 2>&1; then
			missing="${missing}${missing:+, }$key"
		fi
	done
	if [ -z "$missing" ]; then
		cfg_ok=1
		cfg_detail='clean/smudge/process/required/textconv all set (global)'
	else
		cfg_ok=0
		cfg_detail="missing: $missing"
	fi
	if [ -n "$run_cmd" ]; then
		cfg_fix="run: $run_cmd setup --global"
	else
		cfg_fix='run: rgd-git setup --global'
	fi
	check 'git filter config' "$cfg_ok" "$cfg_detail" "$cfg_detail" "$cfg_fix"
fi

printf '%s---%s\n' "$reset" "$reset"
if [ -z "$first_fail" ]; then
	if [ "$flavor" = node ] && [ "$resolves" = 0 ]; then
		printf '%soverall: WORKING%s — run node "%s" doctor inside a clone if its .rgd files are still text\n' "$green" "$reset" "$node_js"
	else
		printf '%soverall: WORKING%s — if a clone still produces text .rgd files, run rgd-git doctor inside that repo\n' "$green" "$reset"
	fi
	exit 0
else
	printf '%soverall: broken at: %s%s — fix the steps in order; the first failure usually causes the rest\n' "$red" "$first_fail" "$reset"
	exit 1
fi
