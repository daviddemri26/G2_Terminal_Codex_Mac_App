"""Manage local consent for the native message queue on eligible Mac App chats."""
import argparse
import fcntl
import os
from pathlib import Path
import secrets
import stat
import sys

from common import BridgeError, DEFAULT_SUPPORT


NAME = 'native-queue-opt-in.json'
GRANT = b'{"schema":1,"scope":"all-eligible-chats"}\n'


SHARED_GRANT = b'{"schema":1,"scope":"all-eligible-chats-including-shared"}\n'


def private_directory(path, parent_fd=None):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
    info = os.fstat(fd)
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        os.close(fd)
        raise BridgeError('The managed directory must be private and owned by this user.')
    return fd


def read_grant(directory):
    try:
        fd = os.open(NAME, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid()
                or info.st_mode & 0o077):
            raise BridgeError('The existing opt-in file is unrecognized or has unsafe permissions.')
        value = stream.read(len(SHARED_GRANT) + 1)
        if value not in (GRANT, SHARED_GRANT):
            raise BridgeError('The existing opt-in is unrecognized.')
        return value


def enable(directory, grant):
    temporary = '.' + NAME + '-' + secrets.token_hex(12)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(grant)
            stream.flush()
            os.fsync(stream.fileno())
        # All grant writers hold the directory lock, including revocation.
        os.replace(temporary, NAME, src_dir_fd=directory, dst_dir_fd=directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass
    os.fsync(directory)


def configure(support, action, include_shared=False):
    if support.resolve(strict=True) != support.absolute():
        raise BridgeError('The managed support path must not contain a symbolic link.')
    support_fd = private_directory(support)
    try:
        if action == 'enable':
            try:
                os.mkdir('state', 0o700, dir_fd=support_fd)
            except FileExistsError:
                pass
        try:
            directory = private_directory('state', support_fd)
        except FileNotFoundError:
            return
        try:
            fcntl.flock(directory, fcntl.LOCK_EX)
            present = read_grant(directory)
            desired = SHARED_GRANT if include_shared else GRANT
            if action == 'enable' and present != desired:
                enable(directory, desired)
            elif action == 'disable' and present:
                os.unlink(NAME, dir_fd=directory)
                os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        os.close(support_fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('enable', 'disable'))
    parser.add_argument('--all-chats', required=True, action='store_true',
                        help='Apply this setting to every eligible conversation selected on the glasses.')
    parser.add_argument('--include-shared', action='store_true',
                        help='Include older chats that Codex makes visible to multiple accounts on this Mac.')
    parser.add_argument('--support', type=Path, default=DEFAULT_SUPPORT)
    args = parser.parse_args()
    try:
        configure(args.support, args.action, args.include_shared)
    except (BridgeError, OSError) as error:
        print(str(error) if isinstance(error, BridgeError) else 'Could not safely access the managed state.', file=sys.stderr)
        return 1
    print('Native queue ' + ('enabled' if args.action == 'enable' else 'disabled') + ' for eligible conversations.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
