"""Read Windows directory generations in batches for comparison with an existing index."""
import ctypes
from ctypes import wintypes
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
