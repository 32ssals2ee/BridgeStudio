"""Read Windows directory generations in batches for comparison with an existing index."""
import ctypes
from ctypes import wintypes
import os
import struct


_kernel = ctypes.WinDLL('kernel32', use_last_error=True)
_open = _kernel.CreateFileW
_open.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                  wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
_open.restype = wintypes.HANDLE
_read = _kernel.GetFileInformationByHandleEx
_read.argtypes = (wintypes.HANDLE, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD)
_close = _kernel.CloseHandle
_close.argtypes = (wintypes.HANDLE,)
# FILE_ID_EXTD_DIR_INFO: next offset, write time, size, attributes, name bytes, 128-bit file ID.
_RECORD = struct.Struct('<I20xq8xq8xII8x16s')


class _Overlapped(ctypes.Structure):
    _fields_ = [('internal', ctypes.c_size_t), ('high', ctypes.c_size_t),
                ('offset', wintypes.DWORD), ('offset_high', wintypes.DWORD), ('event', wintypes.HANDLE)]


_operation = ctypes.POINTER(_Overlapped)
_notify = _kernel.ReadDirectoryChangesW
_notify.argtypes = (wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD, wintypes.BOOL,
                    wintypes.DWORD, wintypes.LPDWORD, _operation, wintypes.LPVOID)
_result = _kernel.GetOverlappedResult
_result.argtypes = (wintypes.HANDLE, _operation, wintypes.LPDWORD, wintypes.BOOL)
_cancel = _kernel.CancelIoEx
_cancel.argtypes = (wintypes.HANDLE, _operation)
_NOTIFY_RECORD = struct.Struct('<III')


def _changed_directories(data):
    offset = 0
    while offset + _NOTIFY_RECORD.size <= len(data):
        step, action, length = _NOTIFY_RECORD.unpack_from(data, offset)
        start = offset + _NOTIFY_RECORD.size
        if not length or length % 2 or start + length > len(data) or action not in (1, 2, 3, 4, 5):
            break
        name = data[start:start + length].decode('utf-16-le', 'surrogatepass')
        yield name.replace(os.sep, '/').rpartition('/')[0]
        if not step:
            return
        if step < _NOTIFY_RECORD.size + length:
            break
        offset += step
    raise OSError('目录变化记录不完整')


class DirectoryChanges:
    """One recursive request per source. No descendant handles that would pin its parent."""
    def __init__(self, root):
        self.buffer = ctypes.create_string_buffer(32768)
        self.pending = None
        # FILE_LIST_DIRECTORY, share read/write/delete, OPEN_EXISTING,
        # FILE_FLAG_BACKUP_SEMANTICS | OPEN_REPARSE_POINT | OVERLAPPED.
        self.handle = _open(str(root), 1, 7, None, 3, 0x42200000, None)
        if self.handle == wintypes.HANDLE(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            self._arm()
        except BaseException:
            self.close()
            raise

    def _arm(self):
        # With a single outstanding operation the file handle itself is the event.
        op = _Overlapped()
        flags = 0x01 | 0x02 | 0x04 | 0x08 | 0x10 | 0x100
        if not _notify(self.handle, self.buffer, len(self.buffer), True, flags, None, ctypes.byref(op), None):
            error = ctypes.get_last_error()
            if error != 997:  # ERROR_IO_PENDING
                raise ctypes.WinError(error)
        self.pending = op

    def changed(self):
        dirty = set()
        size = wintypes.DWORD()
        for _ in range(8):
            if not _result(self.handle, ctypes.byref(self.pending), ctypes.byref(size), False):
                error = ctypes.get_last_error()
                if error == 996:  # ERROR_IO_INCOMPLETE
                    return dirty
                raise ctypes.WinError(error)
            self.pending = None
            if not 0 < size.value <= len(self.buffer):
                raise OSError('目录变化通知溢出')
            data = self.buffer[:size.value]
            self._arm()
            dirty.update(_changed_directories(data))
        raise OSError('目录变化过于频繁')

    def close(self):
        if self.handle is None:
            return
        if self.pending is not None:
            # CancelIoEx only requests cancellation. Keep the buffer and OVERLAPPED
            # alive until Windows acknowledges cancellation or normal completion.
            op = ctypes.byref(self.pending)
            _cancel(self.handle, op)
            _result(self.handle, op, ctypes.byref(wintypes.DWORD()), True)
            self.pending = None
        _close(self.handle)
        self.handle = None


def seek_penalty(root):
    """Read StorageDeviceSeekPenaltyProperty without requesting volume read access."""
    handle = _open('\\\\.\\' + root.drive, 0, 7, None, 3, 0, None)
    if handle == wintypes.HANDLE(-1).value:
        return None
    try:
        ioctl = _kernel.DeviceIoControl
        ioctl.argtypes = (wintypes.HANDLE, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD,
                          wintypes.LPVOID, wintypes.DWORD, wintypes.LPDWORD, wintypes.LPVOID)
        query = struct.pack('<III', 7, 0, 0)
        result = ctypes.create_string_buffer(12)
        length = wintypes.DWORD()
        if ioctl(handle, 0x002D1400, query, len(query), result, len(result), ctypes.byref(length), None):
            if length.value >= 9:
                return bool(result.raw[8])
        return None
    finally:
        _close(handle)


def entries(directory):
    # FILE_LIST_DIRECTORY, share read/write/delete, OPEN_EXISTING, backup semantics + open reparse point.
    handle = _open(str(directory), 1, 7, None, 3, 0x02200000, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        buffer = ctypes.create_string_buffer(65536)
        while _read(handle, 19, buffer, len(buffer)):  # FileIdExtdDirectoryInfo
            pos = 0
            while True:
                step, modified, size, attrs, length, raw_id = _RECORD.unpack_from(buffer, pos)
                start = pos + _RECORD.size
                if length % 2 or start + length > len(buffer):
                    raise OSError('无效的目录项长度')
                name = ctypes.wstring_at(ctypes.addressof(buffer) + start, length // 2)
                if name not in ('.', '..'):
                    yield name, attrs, int.from_bytes(raw_id, 'little'), size, (modified - 116444736000000000) * 100
                if not step:
                    break
                pos += step
                if pos < start + length or pos + _RECORD.size > len(buffer):
                    raise OSError('无效的目录项偏移')
        error = ctypes.get_last_error()
        if error != 18:  # ERROR_NO_MORE_FILES
            raise ctypes.WinError(error)
    finally:
        _close(handle)
