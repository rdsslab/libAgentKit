import os
import exceptions

def read_archivo(ruta):
    """
    Lea un archivo de texto y maneja errores.

    Args:
        ruta (str): El path de los archivos a leer.

    Returns:
        str: El contenido del archivo o un mensaje de error si el archivo no existe,
             no es readable o tiene formato no válido.
    """
    try:
        with open(ruta, 'r+b') as f:
            if not f:
                return exceptions.Fайл_NOT_FOUND
            if not os.access(ruta, 'r'):
                return exceptions.Fайл_NOT_READABLE
            content = f.read()
            if not content:
                return ""
        return content
    except exceptions.Error as e:
        return f"Error al leer el archivo: {e}"