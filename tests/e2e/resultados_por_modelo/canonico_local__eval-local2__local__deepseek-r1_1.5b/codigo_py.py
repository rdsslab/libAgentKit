import os

def read_archivo(ruta):
    """
    Lea un archivo de texto de un archivo de arquivos.

    Args:
        ruta (str): El nombre del archivo de arquivo a leer.

    Returns:
        file: El objeto de file de que se puede leer el contenido.
        Exception: Si el archivo no existe o no es un archivo de texto.

    Raises:
        os.Error: Si el archivo no existe.
        os IOError: Si el archivo no es un archivo de texto.
    """
    try:
        # Verificar si el archivo existe y es un archivo de texto
        if not os.path.isfile(ruta) or not os.path.isfile(ruta, mode='r'):
            raise os IOError("El archivo no existe o no es un archivo de texto")
            
        # Luego leer el contenido del archivo
        try:
            return os.path.gettext(os.open(ruta, os mode='r'))
        except OSError:
            raise